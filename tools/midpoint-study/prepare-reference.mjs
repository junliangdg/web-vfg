import assert from 'node:assert/strict';
import {cpSync,readFileSync,mkdirSync} from 'node:fs';
const base='build/midpoint/', root=base+'reference/';
mkdirSync(root,{recursive:true});
for (const path of ['src','chrome-extension','cmake','CMakeLists.txt','tools/compile-color.cpp','tools/cuda-nvenc-check.cpp','tools/frame-echo-host.cpp'])
  cpSync(path,root+path,{recursive:true});
assert.ok(readFileSync(root+'src/frame_input.h','utf8').includes('gapReferenceInput'));
