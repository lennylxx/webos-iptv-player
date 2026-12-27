import { foldSearchText } from './channel-search';
import { foldChannelName } from './unicode-text';

// Full-width letters, digits, and marks as their ASCII forms ("Ａｌｐｈａ５").
export function halfWidth(text: string): string {
  return text.replace(/[\uff01-\uff5e]/g, char => String.fromCharCode(char.charCodeAt(0) - 0xfee0)).replace(/\u3000/g, ' ');
}

// A name folded, without the spaces and marks it is written with, with
// full-width forms as ASCII and Chinese numerals as digits, so "Alpha5",
// "Alpha-5", "Ａｌｐｈａ５", and "Alpha五" meet.
export function compactName(name: string): string {
  return compact(foldSearchText(halfWidth(name)));
}

export function compactChannelName(name: string): string {
  return compact(foldChannelName(halfWidth(name)));
}

function compact(folded: string): string {
  return folded.replace(/[\s\-_.·・:|/]+/g, '').replace(/[零〇一二两三四五六七八九十]+/g, chineseNumber);
}

const CHINESE_DIGITS: Record<string, number> = {
  零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9,
};

// "五" 5, "十五" 15, "二十" 20, "二十五" 25; digits alone read in turn ("二〇").
function chineseNumber(text: string): string {
  const ten = text.indexOf('十');
  if (ten < 0 || text.indexOf('十', ten + 1) >= 0) {
    return text.split('').map(digit => (digit in CHINESE_DIGITS ? String(CHINESE_DIGITS[digit]) : digit)).join('');
  }
  const tens = ten === 0 ? 1 : CHINESE_DIGITS[text.slice(0, ten)];
  const ones = ten === text.length - 1 ? 0 : CHINESE_DIGITS[text.slice(ten + 1)];
  return tens === undefined || ones === undefined ? text : String(tens * 10 + ones);
}

const QUALITY_TAIL = /(hd|fhd|uhd|sd|4k|8k|hdr|高清|超清|标清|超高清)$/;
// A short country or source tag at the front: "XX:", "XX |", "|XX|", "[XX]", "XX -".
// Bare, it is a few capitals, so a name like "Alpha: The Show" keeps its front.
const LEADING_SPACE = /^\s/;
const LEADING_TAG = /^\s*(\|[^|]{1,8}\||\[[^\]]{1,8}\]|\([^)]{1,8}\)|[A-Z]{2,4}\d?\s*[:|]|[A-Z]{2,3}\s+-\s)\s*/;

/**
 * How much of a name as written its front tag takes, which only the name as
 * written can tell: a bare tag is capitals. The rest is folded on its own,
 * as folding a letter may depend on the tag before it (a final sigma).
 */
export function leadingTagLength(raw: string): number {
  // Every tag starts with a mark or two capitals, after any spaces; most
  // names have none, which a whole playlist's index tells without a match.
  const trimmed = LEADING_SPACE.test(raw) ? raw.replace(/^\s+/, '') : raw;
  const first = trimmed.charCodeAt(0);
  if (first >= 65 && first <= 90) {
    const second = trimmed.charCodeAt(1);
    if (!((second >= 65 && second <= 90) || second >= 0xff01)) return 0;
  } else if (!(first === 124 || first === 91 || first === 40 || first >= 0xff01)) {
    return 0;
  }
  // halfWidth keeps each character, so the match's length is the name's.
  const tag = halfWidth(raw).match(LEADING_TAG);
  return tag ? tag[0].length : 0;
}

// A compacted name without its brackets or a trailing picture quality.
function bareName(compacted: string): string {
  const name = compacted.replace(/[()[\]（）【】]/g, '');
  const bare = name.replace(QUALITY_TAIL, '');
  return bare || name;
}

// A name with no front tag, from its folded form alone, which compacts as its source does.
export function untaggedBaseName(folded: string): string {
  return bareName(compactName(folded));
}

// A name as written, without a front tag or a trailing picture quality, compacted.
export function baseName(raw: string): string {
  const tag = leadingTagLength(raw);
  return bareName(compactChannelName(tag ? raw.slice(tag) : raw));
}
