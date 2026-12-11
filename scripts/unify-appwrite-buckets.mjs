// Copies the profile photos from the avatars bucket into the resources bucket (same file
// ID, same public-read permission) and points users/{uid}.avatarUrl at the copy, so the
// app can run on one bucket (Appwrite's Free plan allows one bucket per project).
// It deletes no file and no bucket.
//
// Before running it, turn on "File level security" in the resources bucket
// (Storage > resources > Security). Without it the copied photos are not public and the
// script refuses to make changes.
//
// Usage (run it before emptying APPWRITE_AVATARS_BUCKET_ID in deploy.config):
//   node --env-file=scripts/deploy.config scripts/unify-appwrite-buckets.mjs           # dry run
//   node --env-file=scripts/deploy.config scripts/unify-appwrite-buckets.mjs --apply   # make the changes
//
// Reads APPWRITE_ENDPOINT, APPWRITE_PROJECT_ID, APPWRITE_API_KEY, APPWRITE_AVATARS_BUCKET_ID
// and APPWRITE_RESOURCES_BUCKET_ID. Firebase credentials come from
// FIREBASE_SERVICE_ACCOUNT_PATH, server/serviceAccountKey.json or
// FIREBASE_SERVICE_ACCOUNT_BASE64, in that order.

import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AppwriteException, Client, Query, Storage } from 'node-appwrite';
import { InputFile } from 'node-appwrite/file';

const require = createRequire(import.meta.url);
const firebaseAdmin = require('firebase-admin');

const PAGE = 100;
const REQUIRED = [
  'APPWRITE_ENDPOINT',
  'APPWRITE_PROJECT_ID',
  'APPWRITE_API_KEY',
  'APPWRITE_AVATARS_BUCKET_ID',
  'APPWRITE_RESOURCES_BUCKET_ID',
];
const missing = REQUIRED.filter(name => !process.env[name]);
if (missing.length > 0) {
  console.error(`Missing environment variables: ${missing.join(', ')}`);
  process.exit(1);
}

const SOURCE_BUCKET = process.env.APPWRITE_AVATARS_BUCKET_ID;
const TARGET_BUCKET = process.env.APPWRITE_RESOURCES_BUCKET_ID;
if (SOURCE_BUCKET === TARGET_BUCKET) {
  console.error('APPWRITE_AVATARS_BUCKET_ID and APPWRITE_RESOURCES_BUCKET_ID are the same bucket: nothing to copy.');
  process.exit(1);
}

const apply = process.argv.includes('--apply');
const storage = new Storage(
  new Client()
    .setEndpoint(process.env.APPWRITE_ENDPOINT)
    .setProject(process.env.APPWRITE_PROJECT_ID)
    .setKey(process.env.APPWRITE_API_KEY)
);

function loadServiceAccount() {
  if (process.env.FIREBASE_SERVICE_ACCOUNT_PATH) {
    return JSON.parse(readFileSync(process.env.FIREBASE_SERVICE_ACCOUNT_PATH, 'utf8'));
  }
  const defaultPath = path.join(path.dirname(fileURLToPath(import.meta.url)), '../server/serviceAccountKey.json');
  if (existsSync(defaultPath)) return JSON.parse(readFileSync(defaultPath, 'utf8'));
  if (process.env.FIREBASE_SERVICE_ACCOUNT_BASE64) {
    return JSON.parse(Buffer.from(process.env.FIREBASE_SERVICE_ACCOUNT_BASE64, 'base64').toString('utf8'));
  }
  console.error('No Firebase service account found (see the header of this script).');
  process.exit(1);
}

firebaseAdmin.initializeApp({ credential: firebaseAdmin.credential.cert(loadServiceAccount()) });
const users = firebaseAdmin.firestore().collection('users');

console.log(apply ? 'mode: apply' : 'mode: dry run (add --apply to make the changes)');

async function listAllFiles(bucketId) {
  const files = [];
  let cursor = null;
  for (;;) {
    const queries = [Query.limit(PAGE)];
    if (cursor) queries.push(Query.cursorAfter(cursor));
    const page = (await storage.listFiles({ bucketId, queries })).files;
    files.push(...page);
    if (page.length < PAGE) return files;
    cursor = page[page.length - 1].$id;
  }
}

async function findFile(bucketId, fileId) {
  try {
    return await storage.getFile({ bucketId, fileId });
  } catch (error) {
    if (error instanceof AppwriteException && error.code === 404) return null;
    throw error;
  }
}

function isSameCompleteFile(source, copy) {
  return (
    copy !== null &&
    copy.chunksUploaded === copy.chunksTotal &&
    copy.sizeOriginal === source.sizeOriginal &&
    copy.signature === source.signature
  );
}

const EXTENSION_BY_MIME = { 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/png': 'png', 'image/gif': 'gif' };

function extensionOf(name) {
  const dot = name.lastIndexOf('.');
  return dot === -1 ? '' : name.slice(dot + 1).toLowerCase();
}

// Avatars were stored as "<uid>-avatar-<ms>" with no extension, which a bucket with
// "Allowed file extensions" rejects, so the copy gets one from its MIME type.
function targetName(file) {
  if (extensionOf(file.name)) return file.name;
  const extension = EXTENSION_BY_MIME[file.mimeType];
  return extension ? `${file.name}.${extension}` : file.name;
}

// 0. The copies are only public if the target bucket honours file permissions.
const target = await storage.getBucket({ bucketId: TARGET_BUCKET });
if (!target.fileSecurity) {
  console.error(
    `\n"File level security" is off in ${target.name} (${TARGET_BUCKET}). Turn it on in ` +
      'Storage > Security first; otherwise the copied photos would not load in the app.'
  );
  if (apply) process.exit(1);
}

// 1. Copy the files
const allowed = target.allowedFileExtensions.map(ext => ext.toLowerCase());
const files = await listAllFiles(SOURCE_BUCKET);
const ready = new Set();
let problems = 0;
console.log(`\n${SOURCE_BUCKET}: ${files.length} file(s)`);

for (const file of files) {
  const name = targetName(file);
  const label = `${file.$id} (${file.name})`;
  const existing = await findFile(TARGET_BUCKET, file.$id);
  if (existing) {
    if (isSameCompleteFile(file, existing)) {
      ready.add(file.$id);
      console.log(`  = ${label} is already in ${TARGET_BUCKET}`);
    } else {
      problems += 1;
      console.warn(`  ! ${label}: ${TARGET_BUCKET} has a different or incomplete file with this ID. Delete it there and run again.`);
    }
    continue;
  }
  if (allowed.length > 0 && !allowed.includes(extensionOf(name))) {
    problems += 1;
    console.warn(`  ! ${label}: ${TARGET_BUCKET} does not accept .${extensionOf(name) || '(no extension)'}`);
    continue;
  }
  if (target.maximumFileSize && file.sizeOriginal > target.maximumFileSize) {
    problems += 1;
    console.warn(`  ! ${label}: larger than the maximum file size of ${TARGET_BUCKET}`);
    continue;
  }
  if (!apply) {
    ready.add(file.$id);
    console.log(`  + ${label} would be copied as ${name}`);
    continue;
  }
  const bytes = await storage.getFileDownload({ bucketId: SOURCE_BUCKET, fileId: file.$id });
  await storage.createFile({
    bucketId: TARGET_BUCKET,
    fileId: file.$id,
    file: InputFile.fromBuffer(new Uint8Array(bytes), name),
    permissions: file.$permissions,
  });
  if (!isSameCompleteFile(file, await findFile(TARGET_BUCKET, file.$id))) {
    problems += 1;
    console.warn(`  ! ${label}: the copy in ${TARGET_BUCKET} does not match the original`);
    continue;
  }
  ready.add(file.$id);
  console.log(`  + ${label} copied as ${name}`);
}

if (problems > 0) {
  console.error(`\n${problems} file(s) with problems. Firestore is left unchanged until they are fixed.`);
  process.exit(1);
}

// 2. Point the profile photos at the copies
const OLD_PATH = `/storage/buckets/${SOURCE_BUCKET}/files/`;
const NEW_PATH = `/storage/buckets/${TARGET_BUCKET}/files/`;
let changed = 0;
let skipped = 0;

const snapshot = await users.get();
console.log(`\nusers: ${snapshot.size} profile(s)`);
for (const doc of snapshot.docs) {
  const { avatarUrl, avatarFileId } = doc.data();
  if (typeof avatarUrl !== 'string' || !avatarUrl.includes(OLD_PATH)) continue;
  if (!ready.has(avatarFileId)) {
    skipped += 1;
    console.warn(`  ! ${doc.id}: its photo ${avatarFileId} is not in ${TARGET_BUCKET}, left as it is`);
    continue;
  }
  if (apply) await doc.ref.update({ avatarUrl: avatarUrl.replace(OLD_PATH, NEW_PATH) });
  changed += 1;
  console.log(`  ${apply ? '~' : '?'} ${doc.id}: avatarUrl ${apply ? 'updated' : 'would be updated'}`);
}

console.log(
  `\nDone. ${changed} profile(s) ${apply ? 'updated' : 'to update'}${skipped ? `, ${skipped} left as they were` : ''}. ` +
    `Nothing was deleted: ${SOURCE_BUCKET} keeps its files.`
);
process.exit(skipped > 0 ? 1 : 0);
