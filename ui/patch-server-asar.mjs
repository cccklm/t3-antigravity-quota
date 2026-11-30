import * as asar from "@electron/asar";
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { assertWriteAllowed } from "./path-guard.mjs";

const asarEntry = import.meta.resolve("@electron/asar");
const { readArchiveHeaderSync, uncacheAll } = await import(new URL("./disk.js", asarEntry));
const { getFileIntegrityFromBuffer } = await import(new URL("./integrity.js", asarEntry));
const { Pickle } = await import(new URL("./pickle.js", asarEntry));
const PROJECT_ROOT = fileURLToPath(new URL("../", import.meta.url));

import {
  applyUsageLimitsBundlePatch,
  EXPECTED_ORIGINAL_BUNDLE_SHA256,
  EXPECTED_ORIGINAL_SERVER_ASAR_SHA256,
  sha256Hex,
  USAGE_LIMITS_ASAR_ENTRY,
} from "./usageLimitsBundlePatch.mjs";

const DEFAULT_SPEC = { originalAsarHash: EXPECTED_ORIGINAL_SERVER_ASAR_SHA256,
  originalEntryHash: EXPECTED_ORIGINAL_BUNDLE_SHA256, entry: USAGE_LIMITS_ASAR_ENTRY,
  patch: applyUsageLimitsBundlePatch };

function parseArgs(argv) {
  const args = {
    mode: "verify",
    asarPath: process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, "Programs", "t3code", "resources", "server.asar") : "",
    backupDir: path.join(PROJECT_ROOT, "data", "ui-backup"),
    allowCDrive: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--mode") args.mode = argv[++i] ?? "";
    else if (token === "--asar") args.asarPath = argv[++i] ?? "";
    else if (token === "--backup-dir") args.backupDir = argv[++i] ?? "";
    else if (token === "--allow-c-drive") args.allowCDrive = true;
    else throw new Error(`Unknown argument: ${token}`);
  }
  if (!["verify", "apply", "restore"].includes(args.mode)) {
    throw new Error(`Invalid --mode "${args.mode}". Expected verify, apply, or restore.`);
  }
  if (!args.asarPath) {
    throw new Error("Missing required --asar <path>.");
  }
  return args;
}

function getHeaderNode(header, entryPath) {
  const parts = entryPath.split("/").filter(Boolean);
  let cursor = header;
  for (const part of parts) {
    if (!cursor?.files?.[part]) {
      throw new Error(`Entry not found in ASAR header: ${entryPath}`);
    }
    cursor = cursor.files[part];
  }
  return cursor;
}

function shiftOffsetsAfter(node, pivotOffset, delta) {
  if (!node || typeof node !== "object") return;
  if (node.files) {
    for (const child of Object.values(node.files)) {
      shiftOffsetsAfter(child, pivotOffset, delta);
    }
    return;
  }
  if (!node.unpacked && node.link === undefined && node.offset !== undefined) {
    const off = BigInt(node.offset);
    if (off > pivotOffset) {
      node.offset = (off + delta).toString();
    }
  }
}

function sha256File(filePath) {
  return sha256Hex(fs.readFileSync(filePath));
}

function assertPlainFile(file) {
  let stat;
  try { stat = fs.lstatSync(file); }
  catch (error) { if (error.code === "ENOENT") return; throw error; }
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink > 1) {
    throw new Error("Backup and manifest entries must be ordinary unlinked files.");
  }
}

function readManifest(backupDir, target, spec) {
  const file = path.join(backupDir, "manifest.json");
  assertPlainFile(file);
  if (!fs.existsSync(file)) return null;
  let manifest;
  try { manifest = JSON.parse(fs.readFileSync(file, "utf8")); }
  catch { throw new Error("Manifest is not valid JSON."); }
  if (!manifest || typeof manifest.asarPath !== "string" ||
      path.resolve(manifest.asarPath).toLowerCase() !== path.resolve(target).toLowerCase() ||
      manifest.originalAsarSha256 !== spec.originalAsarHash ||
      !/^[A-F0-9]{64}$/.test(manifest.patchedAsarSha256 ?? "")) {
    throw new Error("Manifest does not match this installation target.");
  }
  return manifest;
}

function withTemporaryFile(base, use) {
  const temp = `${base}.${randomUUID()}.tmp`;
  const fd = fs.openSync(temp, "wx");
  try {
    fs.closeSync(fd);
    return use(temp);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

function writeManifest(backupDir, manifest) {
  const file = path.join(backupDir, "manifest.json");
  return withTemporaryFile(file, (temp) => {
    const fd = fs.openSync(temp, "w");
    try {
      fs.writeFileSync(fd, `${JSON.stringify(manifest, null, 2)}\n`);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(temp, file);
  });
}

function extractTargetEntry(asarPath, entry = USAGE_LIMITS_ASAR_ENTRY) {
  uncacheAll();
  const winEntry = entry.replace(/\//g, path.sep);
  return asar.extractFile(asarPath, winEntry);
}

export function verifyAsar(asarPath, spec = DEFAULT_SPEC) {
  const asarSha = sha256File(asarPath);
  const entryBuf = extractTargetEntry(asarPath, spec.entry);
  const entrySha = sha256Hex(entryBuf);
  const patchCheck =
    entrySha === spec.originalEntryHash
      ? spec.patch(entryBuf.toString("utf8"))
      : null;

  return {
    asarPath: path.resolve(asarPath),
    asarSha256: asarSha,
    matchesOriginalAsar: asarSha === spec.originalAsarHash,
    entryPath: spec.entry,
    entrySha256: entrySha,
    matchesOriginalEntry: entrySha === spec.originalEntryHash,
    predictedPatchedEntrySha256: patchCheck?.patchedSha256 ?? null,
    predictedPatchedEntryBytes: patchCheck ? Buffer.byteLength(patchCheck.patchedSource, "utf8") : null,
  };
}

export function applyPatchToAsar(asarPath, backupDir, allowCDrive = false, spec = DEFAULT_SPEC) {
  assertWriteAllowed(asarPath, allowCDrive);
  assertWriteAllowed(backupDir, allowCDrive);
  const resolvedAsar = path.resolve(asarPath);
  const asarShaBefore = sha256File(resolvedAsar);
  if (asarShaBefore !== spec.originalAsarHash) {
    throw new Error(
      `server.asar SHA-256 mismatch: expected ${spec.originalAsarHash}, got ${asarShaBefore}. T3 may have updated; keep using the HTTP source without this optional UI patch.`,
    );
  }

  const rawAsar = fs.readFileSync(resolvedAsar);
  const { header, headerSize } = readArchiveHeaderSync(resolvedAsar);
  const dataStart = 8 + headerSize;
  const targetNode = getHeaderNode(header, spec.entry);
  if (targetNode.unpacked || targetNode.offset === undefined) {
    throw new Error(`Expected packed file for ${spec.entry}`);
  }

  const oldOffset = Number(targetNode.offset);
  const oldSize = Number(targetNode.size);
  const originalEntryBuf = rawAsar.subarray(dataStart + oldOffset, dataStart + oldOffset + oldSize);
  const { patchedSource, originalSha256, patchedSha256 } = spec.patch(
    originalEntryBuf.toString("utf8"),
  );
  const patchedEntryBuf = Buffer.from(patchedSource, "utf8");

  fs.mkdirSync(backupDir, { recursive: true });
  readManifest(backupDir, resolvedAsar, spec);
  const backupAsarPath = path.join(backupDir, "server.asar.orig.bak");
  const backupEntryPath = path.join(backupDir, `${path.basename(spec.entry)}.orig`);
  for (const file of [backupAsarPath, backupEntryPath, path.join(backupDir, "manifest.json")]) {
    assertWriteAllowed(file, allowCDrive);
    assertPlainFile(file);
  }
  if (!fs.existsSync(backupAsarPath)) {
    fs.copyFileSync(resolvedAsar, backupAsarPath, fs.constants.COPYFILE_EXCL);
  }
  if (sha256File(backupAsarPath) !== spec.originalAsarHash) {
    throw new Error("Backup SHA-256 mismatch; refusing installation.");
  }
  withTemporaryFile(backupEntryPath, (temp) => {
    fs.writeFileSync(temp, originalEntryBuf);
    fs.renameSync(temp, backupEntryPath);
  });

  const delta = BigInt(patchedEntryBuf.length - oldSize);
  shiftOffsetsAfter(header, BigInt(oldOffset), delta);
  targetNode.size = patchedEntryBuf.length;
  targetNode.integrity = getFileIntegrityFromBuffer(patchedEntryBuf);

  const headerPickle = Pickle.createEmpty();
  headerPickle.writeString(JSON.stringify(header));
  const nextHeaderBuf = headerPickle.toBuffer();
  const sizePickle = Pickle.createEmpty();
  sizePickle.writeUInt32(nextHeaderBuf.length);
  const nextSizeBuf = sizePickle.toBuffer();

  return withTemporaryFile(`${resolvedAsar}.patched`, (tmpPath) => {
    const fd = fs.openSync(tmpPath, "w");
    try {
      fs.writeSync(fd, nextSizeBuf);
      fs.writeSync(fd, nextHeaderBuf);
      fs.writeSync(fd, rawAsar, dataStart, oldOffset);
      fs.writeSync(fd, patchedEntryBuf);
      fs.writeSync(
        fd,
        rawAsar,
        dataStart + oldOffset + oldSize,
        rawAsar.length - (dataStart + oldOffset + oldSize),
      );
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    const reExtractedBuf = extractTargetEntry(tmpPath, spec.entry);
    const reExtractedSha = sha256Hex(reExtractedBuf);
    if (reExtractedSha !== patchedSha256) {
      throw new Error(
        `Verification failed after repacking: expected ${patchedSha256}, got ${reExtractedSha}.`,
      );
    }
    const asarShaAfter = sha256File(tmpPath);

    const manifest = {
      preparedAt: new Date().toISOString(),
      asarPath: resolvedAsar,
      backupAsarPath: path.resolve(backupAsarPath),
      backupEntryPath: path.resolve(backupEntryPath),
      entryPath: spec.entry,
      originalAsarSha256: asarShaBefore,
      patchedAsarSha256: asarShaAfter,
      originalEntrySha256: originalSha256,
      patchedEntrySha256: patchedSha256,
      originalEntryBytes: oldSize,
      patchedEntryBytes: patchedEntryBuf.length,
    };
    // Persist recovery information before replacing the target. A crash after rename is recoverable.
    writeManifest(backupDir, manifest);
    if (sha256File(resolvedAsar) !== asarShaBefore) {
      throw new Error("Installation target changed during preparation; refusing replacement.");
    }
    fs.renameSync(tmpPath, resolvedAsar);
    uncacheAll();
    return manifest;
  });
}

export function restoreAsar(asarPath, backupDir, allowCDrive = false, spec = DEFAULT_SPEC) {
  assertWriteAllowed(asarPath, allowCDrive);
  const resolvedAsar = path.resolve(asarPath);
  const currentSha = sha256File(resolvedAsar);
  if (currentSha === spec.originalAsarHash) {
    return { restoredAsarPath: resolvedAsar, restoredAsarSha256: currentSha, matchesOriginal: true };
  }
  const manifest = readManifest(backupDir, resolvedAsar, spec);
  if (!manifest || currentSha !== manifest.patchedAsarSha256) {
    throw new Error("Target SHA-256 is unknown; refusing to overwrite an upgraded or modified installation.");
  }
  const backupAsarPath = path.join(backupDir, "server.asar.orig.bak");
  assertPlainFile(backupAsarPath);
  if (!fs.existsSync(backupAsarPath)) {
    throw new Error(`Backup file not found: ${backupAsarPath}`);
  }
  const backupSha = sha256File(backupAsarPath);
  if (backupSha !== spec.originalAsarHash) {
    throw new Error(
      `Backup SHA-256 mismatch: expected ${spec.originalAsarHash}, got ${backupSha}.`,
    );
  }
  return withTemporaryFile(`${resolvedAsar}.restore`, (tmpPath) => {
    fs.copyFileSync(backupAsarPath, tmpPath);
    if (sha256File(tmpPath) !== spec.originalAsarHash ||
        sha256File(resolvedAsar) !== currentSha) {
      throw new Error("Restore source or target changed; refusing replacement.");
    }
    fs.renameSync(tmpPath, resolvedAsar);
    uncacheAll();
    const restoredSha = sha256File(resolvedAsar);
    if (restoredSha !== spec.originalAsarHash) {
      throw new Error(
        `Restore verification failed: expected ${spec.originalAsarHash}, got ${restoredSha}.`,
      );
    }
    return {
      restoredAsarPath: resolvedAsar,
      restoredAsarSha256: restoredSha,
      matchesOriginal: restoredSha === spec.originalAsarHash,
    };
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
const args = parseArgs(process.argv.slice(2));
const result =
  args.mode === "verify"
    ? verifyAsar(args.asarPath)
    : args.mode === "apply"
      ? applyPatchToAsar(args.asarPath, args.backupDir, args.allowCDrive)
      : restoreAsar(args.asarPath, args.backupDir, args.allowCDrive);
console.log(JSON.stringify(result, null, 2));
if (args.mode === "verify" && (!result.matchesOriginalAsar || !result.matchesOriginalEntry)) process.exitCode = 2;
}
