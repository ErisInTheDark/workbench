/*
 * No exports. Wards for kaomoji detection: whole faces (arms and sparkles included) split out of prose,
 * while prose brackets, arrows, bullets, digits and other scripts' text stay plain; code finds faces only.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { splitKaomoji } from "./kaomoji-spans";

function kaomojiIn(text: string) {
  return splitKaomoji(text).flatMap((part) => part.kind === "kaomoji" ? [part.text] : []);
}

test("parts rebuild the original text", () => {
  for (const text of ["yay ヾ(≧▽≦)ﾉ done", "plain prose", "", "a ♡ b (see docs) ʚ♡ɞ"]) {
    assert.equal(splitKaomoji(text).map((part) => part.text).join(""), text);
  }
});

test("whole faces split out of prose, arms and sparkles included", () => {
  const faces = [
    "ヾ(≧▽≦)ﾉ", "ʚ(｡˃ ᵕ ˂ )ɞ", "ヾ(๑╹◡╹)ﾉ", "(✿◠‿◠)", "(＾▽＾)", "(๑>ᴗ<๑)", "(˶ˆᗜˆ˵)", "٩(ˊᗜˋ)و",
    "(๑˃ᴗ˂)ﻭ", "(≧◡≦)♡", "(ﾉ◕ヮ◕)ﾉ':･ﾟ✧", "(｡•̀ᴗ-)✧", "(ง •̀ω•́)ง✧", "(˵ •̀ ᴗ •́ ˵)✧", "୧(๑•̀⌄•́๑)૭",
    "(｡♥‿♥｡)", "(灬♥ω♥灬)", "(˶˃ ᵕ ˂˶)♡", "(๑˘︶˘๑)", "✧(≖ ◡ ≖✿)", "(˘͈ ᵕ ˘͈♡)", "(☆▽☆)و", "(˶˃⤙˂˶)",
    "(¬,¬ )", "(╬ Ò﹏Ó)و✧", "(๑•̀ㅂ•́)و✧", "(¬‿¬)", "(￣▽￣)ゞ", "(๑¯◡¯๑)", "(⊙ˍ☉)", "(・・ )？", "(╥ω╥)",
    "(・ˍ・;)", "(๑°ㅁ°๑)", "Σ(°ロ°)", "(｡•́︿•̀｡)", "(๑•́ ₃ •̀๑)", "(っ˘̩╭╮˘̩)っ", "¯\\_(ツ)_/¯",
    "ʕ•ᴥ•ʔ", "(づ｡◕‿‿◕｡)づ", "(ノಠ益ಠ)ノ", "(=^･ω･^=)", "ʚ♡ɞ", "┻━┻", "♡", "✧",
  ];
  for (const face of faces) {
    assert.deepEqual(kaomojiIn(`ok ${face} next`), [face], face);
    assert.deepEqual(kaomojiIn(`done${face}`), [face], `glued ${face}`);
  }
  assert.deepEqual(kaomojiIn("so (๑˘︶˘๑) and then (╥﹏╥), nooo"), ["(๑˘︶˘๑)", "(╥﹏╥)"]);
  assert.deepEqual(kaomojiIn("(╯°□°)╯︵ ┻━┻"), ["(╯°□°)╯︵", "┻━┻"]);
  assert.deepEqual(kaomojiIn("かわいい♡"), ["♡"]);
});

test("code finds faces only, so box drawing and lone symbols stay content", () => {
  const inCode = (text: string) => splitKaomoji(text, { decorations: false }).flatMap((part) => part.kind === "kaomoji" ? [part.text] : []);
  assert.deepEqual(inCode("├── src\n│   └── index.ts ✓ ♡"), []);
  assert.deepEqual(inCode("log(\"(╯°□°)╯︵ ┻━┻\") // ✧"), ["(╯°□°)╯︵"]);
});

test("prose, symbols and other scripts stay plain", () => {
  for (const text of [
    "(see docs)", "(e.g.)", "(1/2)", "foo(bar)", "(a)", "(x)", "a → b", "• item", "x ≥ 3", "50°C", "©2026",
    "“quoted” — dash…", "東京（とうきょう）。", "（ノート）", "안녕하세요 (한국어)", "ภาษาไทย", "مرحبا (عربي)",
    "(^_^)", "(T_T)", "(a → b)", "(a · b)", "price (€5)", "f(x) = y²", "(café)", "the (naïve) one", "½ × ¼",
  ]) {
    assert.deepEqual(kaomojiIn(text), [], text);
  }
});
