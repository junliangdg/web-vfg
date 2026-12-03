import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const extensionFile = name => readFile(new URL(`../chrome-extension/${name}`, import.meta.url), 'utf8');
const [i18nScript, english, chinese] = await Promise.all([
  extensionFile('i18n.js'),
  extensionFile('_locales/en/messages.json').then(JSON.parse),
  extensionFile('_locales/zh_CN/messages.json').then(JSON.parse),
]);

assert.deepEqual(Object.keys(chinese).sort(), Object.keys(english).sort());
for (const catalog of [english, chinese]) {
  for (const [key, entry] of Object.entries(catalog)) {
    assert.ok(entry.message.trim(), `Empty message ${key}`);
    const placeholders = new Set(Array.from(entry.message.matchAll(/\$(\w+)\$/g), match => match[1]));
    assert.deepEqual([...placeholders].sort(), Object.keys(entry.placeholders ?? {}).sort(), key);
    assert.deepEqual(entry.placeholders, english[key].placeholders, key);
  }
}

export function extensionContext(globals, locale = 'zh-CN') {
  const messages = locale === 'zh-CN' ? chinese : english;
  globals.chrome.i18n = {
    getUILanguage: () => locale,
    getMessage(key, values = []) {
      const entry = messages[key] ?? english[key];
      if (!entry) throw Error(`Missing extension message ${key}`);
      return entry.message.replace(/\$(\w+)\$/g, (_, name) => {
        const index = Number(entry.placeholders[name].content.slice(1)) - 1;
        if (index >= values.length) throw Error(`Missing substitution for ${key}.${name}`);
        return values[index];
      });
    },
  };
  const context = vm.createContext(globals);
  context.importScripts = name => {
    if (name !== 'i18n.js') throw Error(`Unexpected script ${name}`);
    vm.runInContext(i18nScript, context, { filename: name });
  };
  context.importScripts('i18n.js');
  return context;
}
