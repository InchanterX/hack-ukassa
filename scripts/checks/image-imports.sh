#!/bin/sh
# Exercise the packaged modules, not the build workspace: catches omitted runtime assets.
set -eu
[ "$#" -eq 1 ] || { echo 'Usage: image-imports.sh APP_IMAGE' >&2; exit 2; }
docker run --rm --entrypoint node "$1" --input-type=module -e '
import { readdir } from "node:fs/promises";
const modules = await readdir("./server/dist/modules", { withFileTypes: true });
if (!modules.some(entry => entry.isDirectory())) throw new Error("No packaged server modules");
for (const entry of modules.filter(entry => entry.isDirectory())) {
  await import(`./server/dist/modules/${entry.name}/index.js`);
  console.log(`Imported ${entry.name}`);
}
'
