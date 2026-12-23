'use strict';
// TTS 送出前把阿拉伯數字逐位轉成國字（不加十百千），畫面文字不變。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function load() {
  const window = { addEventListener() {} };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../public/tts.js'), 'utf8'), { window, console });
  return window.numbersToChineseSpeech;
}

test('numbers in narration are read digit by digit as Chinese numerals', () => {
  const speak = load();
  const cases = {
    '0': '零', '10': '一零', '15': '一五', '105': '一零五', '1010': '一零一零', '10001': '一零零零一',
    '2': '二', '200': '二零零', '2個元素': '二個元素', 'n=2': 'n=二', '第3步': '第三步',
    '3.14': '三點一四', '50%': '百分之五零', '1,000': '一零零零', '2024年': '二零二四年',
    '007': '零零七', '０１２': '零一二',
    '-5': '負五', 'x = -3': 'x = 負三', 'i-1': 'i-一', 'i - 1': 'i - 一', 'a[i-1]': 'a[i-一]',
    '沒有數字': '沒有數字',
  };
  for (const [input, expected] of Object.entries(cases)) assert.equal(speak(input), expected, input);
});
