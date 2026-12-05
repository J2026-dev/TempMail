#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const serverRoot = fileURLToPath(new URL('..', import.meta.url));
const sourceRoot = path.join(serverRoot, 'src');

async function listJavaScriptFiles(directory) {
  const entries = await fs.readdir(directory, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const fullPath = path.join(directory, entry.name);
    if (entry.isDirectory()) files.push(...await listJavaScriptFiles(fullPath));
    else if (entry.isFile() && entry.name.endsWith('.js')) files.push(fullPath);
  }
  return files;
}

function importBindings(source) {
  const bindings = [];
  const pattern = /import\s+(?!['"])([\s\S]*?)\s+from\s+['"]([^'"]+)['"]/g;
  for (const match of source.matchAll(pattern)) {
    const clause = match[1].trim();
    const specifier = match[2];
    const namedMatch = clause.match(/\{([\s\S]*?)\}/);
    const named = namedMatch
      ? namedMatch[1].split(',').map((item) => item.trim()).filter(Boolean)
        .map((item) => item.split(/\s+as\s+/i)[0].trim())
      : [];
    const hasDefault = !clause.startsWith('{') && !clause.startsWith('*') &&
      !/^\*\s+as\s+/i.test(clause);
    const namespace = clause.match(/\*\s+as\s+([A-Za-z_$][\w$]*)/i)?.[1] || null;
    bindings.push({ specifier, named, hasDefault, namespace });
  }
  return bindings;
}

async function checkEntryPointImports() {
  const entryPath = path.join(sourceRoot, 'index.js');
  const source = await fs.readFile(entryPath, 'utf8');
  for (const binding of importBindings(source)) {
    if (!binding.specifier.startsWith('.')) continue;
    const target = await import(pathToFileURL(path.resolve(path.dirname(entryPath), binding.specifier)).href);
    if (binding.hasDefault && !('default' in target)) {
      throw new Error(`${binding.specifier} 缺少 index.js 所需的默认导出`);
    }
    for (const name of binding.named) {
      if (!(name in target)) throw new Error(`${binding.specifier} 缺少 index.js 所需的命名导出 ${name}`);
    }
  }
}

async function main() {
  const files = (await listJavaScriptFiles(sourceRoot))
    .filter((file) => file !== path.join(sourceRoot, 'index.js'))
    .filter((file) => !file.startsWith(path.join(sourceRoot, 'cli') + path.sep));

  for (const file of files) {
    await import(pathToFileURL(file).href);
    if (file.startsWith(path.join(sourceRoot, 'routes') + path.sep)) {
      const loaded = await import(pathToFileURL(file).href);
      if (!('default' in loaded)) throw new Error(`${path.relative(serverRoot, file)} 缺少默认导出的 Express Router`);
    }
  }
  await checkEntryPointImports();
  process.stdout.write(`模块加载检查通过：${files.length} 个服务端模块，入口导入绑定有效\n`);
}

main().catch((error) => {
  process.stderr.write(`模块加载检查失败：${error.stack || error.message}\n`);
  process.exitCode = 1;
});
