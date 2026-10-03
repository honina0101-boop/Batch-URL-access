import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { deflateRawSync } from "node:zlib";
import { crc32 } from "./checksum.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const extensionRoot = join(root, "extension");
const manifest = JSON.parse(await readFile(join(extensionRoot, "manifest.json"), "utf8"));
const files = [];
async function collect(directory, prefix = "") {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    const name = prefix + entry.name;
    if (entry.isDirectory()) await collect(path, name + "/");
    else files.push({ name: "url-sequence/" + name, data: await readFile(path) });
  }
}
await collect(extensionRoot);
for (const icon of Object.values(manifest.icons)) await readFile(join(extensionRoot, icon));
files.push({ name: "url-sequence/README.md", data: await readFile(join(root, "README.md")) });
files.sort((a, b) => a.name.localeCompare(b.name));

const localChunks = [], centralChunks = [];
let offset = 0;
for (const file of files) {
  const name = Buffer.from(file.name);
  const compressed = deflateRawSync(file.data, { level: 9 });
  const checksum = crc32(file.data);
  const header = Buffer.alloc(30);
  header.writeUInt32LE(0x04034b50, 0);
  header.writeUInt16LE(20, 4);
  header.writeUInt16LE(0x0800, 6);
  header.writeUInt16LE(8, 8);
  header.writeUInt16LE(0x21, 12);
  header.writeUInt32LE(checksum, 14);
  header.writeUInt32LE(compressed.length, 18);
  header.writeUInt32LE(file.data.length, 22);
  header.writeUInt16LE(name.length, 26);
  localChunks.push(header, name, compressed);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(20, 4);
  central.writeUInt16LE(20, 6);
  central.writeUInt16LE(0x0800, 8);
  central.writeUInt16LE(8, 10);
  central.writeUInt16LE(0x21, 14);
  central.writeUInt32LE(checksum, 16);
  central.writeUInt32LE(compressed.length, 20);
  central.writeUInt32LE(file.data.length, 24);
  central.writeUInt16LE(name.length, 28);
  central.writeUInt32LE(offset, 42);
  centralChunks.push(central, name);
  offset += header.length + name.length + compressed.length;
}
const central = Buffer.concat(centralChunks);
const end = Buffer.alloc(22);
end.writeUInt32LE(0x06054b50, 0);
end.writeUInt16LE(files.length, 8);
end.writeUInt16LE(files.length, 10);
end.writeUInt32LE(central.length, 12);
end.writeUInt32LE(offset, 16);
const dist = join(root, "dist");
await mkdir(dist, { recursive: true });
const destination = join(dist, "url-sequence-" + manifest.version + ".zip");
const archive = Buffer.concat([...localChunks, central, end]);
await writeFile(destination, archive);
console.log("Packaged " + files.length + " files (" + archive.length + " bytes): " + destination);
