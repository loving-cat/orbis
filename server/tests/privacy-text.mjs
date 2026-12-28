/** 合成样本验证替换边界、类别和回调；不读实际配置或用户数据。 */
import assert from 'node:assert/strict';
import examples from 'libphonenumber-js/examples.mobile.json';
import { getCountries, getExampleNumber } from 'libphonenumber-js/max';
import { maskPrivacyText, privacyFieldKind } from '../src/privacy-text.js';

let passed = 0;
let failed = 0;
function check(name, fn) {
  try {
    fn();
    passed++;
    console.log('✓', name);
  } catch (error) {
    failed++;
    console.log('✗', name, error.message);
  }
}

// 模拟替换仅记类别与准确片段。核对边界，避免把引号、分隔符、句子一并藏起来。
function verify(text, expected, options = {}) {
  const calls = [];
  const actual = maskPrivacyText(text, {
    ...options,
    replace(kind, original) {
      calls.push([kind, original]);
      return `[${kind}_1a9f4281_${calls.length}]`;
    },
  });
  assert.deepEqual(calls, expected);
  let offset = 0;
  let reference = '';
  for (const [i, [kind, original]] of expected.entries()) {
    const start = text.indexOf(original, offset);
    assert.notEqual(start, -1);
    reference += text.slice(offset, start) + `[${kind}_1a9f4281_${i + 1}]`;
    offset = start + original.length;
  }
  assert.equal(actual, reference + text.slice(offset));
  assert.equal(maskPrivacyText(actual, { ...options, replace() { assert.fail('重复处理了代号'); } }), actual);
}

const value = ['Tide', 937, 'blue', '!'].join('');
const opaque = ['Ax', '7z'].join('').repeat(7);
const mail = ['person+news', 'mail.example.invalid'].join('@');
const phone = ['138', '0000', '2468'].join('');
const marker = (side, type) => ['-'.repeat(5), side, ' ', type, ' PRIVATE KEY', '-'.repeat(5)].join('');
const pem = [marker('BEGIN', 'OPENSSH'), opaque, opaque, marker('END', 'OPENSSH')].join('\r\n');

check('对象字段按完整名称分类，预算和普通键名不属于凭据', () => {
  for (const [kind, keys] of [
    ['PASSWORD', ['password', 'passwd', 'pwd', 'passphrase', '密码', '口令', 'DB_PASSWORD',
      '登录口令', '账号密码', '用户密码', '访问口令', '新密码', '数据库密码']],
    ['TOKEN', ['Authorization', 'Proxy-Authorization', 'token', 'access_token', 'refreshToken', 'auth-token', '令牌']],
    ['API_KEY', ['apiKey', 'API_KEY', 'X-API-Key', 'client_secret', 'AWS_SECRET_ACCESS_KEY', '密钥']],
    ['PRIVATE_KEY', ['private_key', 'privateKey', '私钥']],
    [null, ['key', 'name', 'max_tokens', 'totalTokens', 'tokenBudget', 'token_count', 'tokenizer', 'passwordHint', 'publicKey',
      '记住密码', '是否需要密码', '密码长度', '口令提示', null, {}]],
  ]) for (const key of keys) assert.equal(privacyFieldKind(key), kind);
});

check('中英文混排、引号和中文口令上下文', () => {
  const phrase = ['snow', 'pipe', '89'].join(' ');
  verify(`用密码 ${value} 帮我登录 https://example.invalid/，口令为「${phrase}」。`,
    [['PASSWORD', value], ['PASSWORD', phrase]]);
  verify(`登录密码是${value}，API 密钥：${opaque}。令牌=${opaque}。`,
    [['PASSWORD', value], ['API_KEY', opaque], ['TOKEN', opaque]]);
  verify(`pwd=${value}; PASSWORD : '${phrase}'\npasswd: ${value}`,
    [['PASSWORD', value], ['PASSWORD', phrase], ['PASSWORD', value]]);
  const chinese = ['示例', '值'].join('');
  verify(`用密码 ${chinese} 帮我登录 Orbis`, [['PASSWORD', chinese]]);
  verify(`我的口令是${value}帮我登录。`, [['PASSWORD', value]]);
});

check('带模板符号或方括号的引号密码仍遮盖，标准代号和纯占位词保留', () => {
  for (const raw of ['[' + value + ']', '$' + '{' + value + '}', '{{' + value + '}}',
    '<' + value + '>', '<secret>' + value, 'env.' + value, '[PASSWORD_1234abcd_1]' + value]) {
    verify('pwd="' + raw + '"', [['PASSWORD', raw]]);
  }
  for (const raw of ['[PASSWORD_1234abcd_1]', '[已脱敏]', '$' + '{PASSWORD}', 'your_password_here']) {
    verify('pwd="' + raw + '"', []);
  }
});

check('裸密码的未闭合括号与内嵌尖括号属于值，明确代码调用仍跳过', () => {
  for (const raw of ['my(' + value, 'a(' + value + '(blue', 'ab<' + value + '>c']) {
    verify('pwd=' + raw + '，请核对', [['PASSWORD', raw]]);
  }
  verify('pwd = getPassword(); token = getSecret("id");', []);
});

check('JSON 转义与环境变量赋值，仅替换值', () => {
  const escaped = ['a', '\\', '"', 'two three', opaque].join('');
  verify(`{"password":"${escaped}","apiKey":"${opaque}","access_token":"${opaque}"}`,
    [['PASSWORD', escaped], ['API_KEY', opaque], ['TOKEN', opaque]]);
  verify(`export OPENAI_API_KEY=${opaque}\r\nclient_secret: ${value}`,
    [['API_KEY', opaque], ['API_KEY', value]]);
  const nested = JSON.stringify({ log: JSON.stringify({ password: value }) });
  verify(nested, [['PASSWORD', value]]);
  const symbols = [value, '#', '%', '&', 'q'].join('');
  verify(`--password ${symbols} --token ${opaque}`, [['PASSWORD', symbols], ['TOKEN', opaque]]);
});

check('JSON 的冒号两侧可换行，识别单引号、裸键和逗号分隔的多个值', () => {
  verify(`{"password":\n"${value}","apiKey"\r\n:\r\n  "${opaque}"}`,
    [['PASSWORD', value], ['API_KEY', opaque]]);
  verify(`{'password'\n:\n'${value}', token:\n  "${opaque}"}`, [['PASSWORD', value], ['TOKEN', opaque]]);
  verify(`{"登录口令"\n:\n"${value}",pwd:${value},token:${opaque}}`,
    [['PASSWORD', value], ['PASSWORD', value], ['TOKEN', opaque]]);
});

check('紧贴中文指令或引号的密码和英文登录指令', () => {
  for (const text of [
    `请用密码${value}帮我登录`, `使用密码“${value}”登录`,
    `用口令「${value}」登录`, `输入密码${value}登录系统`,
    `密码，${value}，登录`, `口令, ${value}, 帮我登录`,
    `Use password ${value} to login`, `sign in with password ${value}`,
  ]) verify(text, [['PASSWORD', value]]);
});

check('代码的点访问、下标属性和括号密码', () => {
  verify(`credentials.password = '${value}'; config.apiKey = "${opaque}"`,
    [['PASSWORD', value], ['API_KEY', opaque]]);
  verify(`user['password'] = '${value}'; session["token"] = "${opaque}"`,
    [['PASSWORD', value], ['TOKEN', opaque]]);
  const parens = ['wave', 905, '(hello)'].join('');
  verify(`密码：${parens}。pwd=${parens}`, [['PASSWORD', parens], ['PASSWORD', parens]]);
});

check('URL 的凭据参数不破坏其余查询值和锚点', () => {
  const query = [opaque, '%2B%26%3D'].join('');
  verify(`https://example.invalid/a?next=one&api_key=${query}&token=${opaque}#top`,
    [['API_KEY', query], ['TOKEN', opaque]]);
  verify(`https://example.invalid/path?key=${opaque}&x=10`, [['API_KEY', opaque]]);
  verify(`https://example.invalid/?auth=${opaque}&x=1`, [['TOKEN', opaque]]);
  verify(`https://demo:${value}@example.invalid/v1`, [['PASSWORD', value]]);
});

check('Bearer 保留方案前缀和 Base64 填充，不重复标注凭据', () => {
  const code = opaque + '.a+/==';
  verify(`{"Authorization":"Bearer ${code}"}\nBearer ${opaque}`, [['TOKEN', code], ['TOKEN', opaque]]);
  verify(`authorization: bearer ${code}\nX-API-Key: ${opaque}`, [['TOKEN', code], ['API_KEY', opaque]]);
});

check('无标签的常见供应商密钥和 JWT', () => {
  const samples = [];
  for (const prefix of ['sk-', 'sk-ant-', 'sk-proj-', 'sk_live_', 'nvapi-', 'gsk_', 'AIza']) {
    samples.push(['API_KEY', prefix + opaque.repeat(2)]);
  }
  samples.push(['API_KEY', 'AKIA' + 'A3'.repeat(8)]);
  for (const prefix of ['ghp_', 'github_pat_', 'glpat-', 'xoxb-', 'hf_']) samples.push(['TOKEN', prefix + opaque.repeat(2)]);
  samples.push(['TOKEN', ['eyJ' + opaque, 'eyJ' + opaque, opaque].join('.')]);
  verify(samples.map(([, v]) => v).join('，'), samples);
});

check('多行私钥块整体替换，不吞掉前后普通内容', () => {
  const raw = pem.replaceAll('OPENSSH ', '');
  verify(`开头\n${pem}\n中间\n${raw}\n结尾`, [['PRIVATE_KEY', pem], ['PRIVATE_KEY', raw]]);
  const escaped = pem.replaceAll('\r\n', '\\n');
  verify(`{"private_key":"${escaped}"}`, [['PRIVATE_KEY', escaped]]);
});

check('个人信息开关独立，凭据内部有邮箱也只处理一次', () => {
  const prefixed = '+86 ' + ['136', '2468', '1357'].join('-');
  const text = `请联系${mail}，电话${phone} 或 ${prefixed}，pwd="${mail}"`;
  verify(text, [['EMAIL', mail], ['PHONE', phone], ['PHONE', prefixed], ['PASSWORD', mail]]);
  verify(`${mail} ${phone} ${prefixed} pwd=${opaque}`, [['PASSWORD', opaque]], { personal: false });
});

// 分段构造样本，核对传给回调的是原始格式，不能丢区号、括号和前导零。
const international = [
  ['+1', '(202)', '555-0173'].join(' '),
  ['+44', '7400', '000007'].join(''),
  ['+81', '90', '1234', '5678'].join('-'),
  ['+55', '11', '91234-5678'].join(' '),
  ['+27', '71', '234', '5678'].join(' '),
  ['+61', '491', '570', '006'].join(' '),
];
const dialOut = [
  ['0049', '1512', '3456789'].join(' '),
  ['00', '91', '98765', '43210'].join(''),
];
const local = [
  ['Mobile: ', ['(202)', '555-0173'].join(' ')],
  ['电话：', ['090', '1234', '5678'].join('-')],
  ['Phone: ', ['07400', '000007'].join(' ')],
  ['手机 ', ['0491', '570', '006'].join(' ')],
  ['Tel: ', ['06', '12', '34', '56', '78'].join(' ')],
];

check('逐地区校验号码库的全部移动号码样本，国际格式和带语境的国内格式', () => {
  const regions = getCountries();
  assert.ok(regions.length >= 240);
  for (const country of regions) {
    const phone = getExampleNumber(country, examples);
    assert.ok(phone, country);
    for (const number of [phone.number, phone.formatInternational(), '00' + phone.number.slice(1)]) {
      verify(number, [['PHONE', number]]);
    }
    const national = phone.formatNational();
    verify('Mobile: ' + national, [['PHONE', national]]);
  }
  console.log('移动号码地区样本覆盖 ' + regions.length + ' 个地区 × 4 种格式');
});

check('国际号码覆盖六大洲，保留原格式和中英文标点', () => {
  const text = international.join('，') + '。';
  verify(text, international.map((number) => ['PHONE', number]));
});

check('国际拨号前缀 00 支持紧凑与空格分组两种形式', () => {
  verify(dialOut.join(' / '), dialOut.map((number) => ['PHONE', number]));
});

check('有电话语境时识别各地本地号码，保留标签和前导零', () => {
  for (const [label, number] of local) verify(label + number, [['PHONE', number]]);
});

check('空格分隔的相邻号码和日期分别识别，不吞日期', () => {
  const us = international[0];
  const day = '2026-12-21';
  const grouped = ['+1', '202', '555', '0173'].join(' ');
  verify(grouped + ' ' + day, [['PHONE', grouped]]);
  verify([phone, phone, phone].join(' '), Array(3).fill(['PHONE', phone]));
  verify('电话：' + us + ' ' + phone, [['PHONE', us], ['PHONE', phone]]);
  verify('电话：' + us + ' ' + day + ' 备注', [['PHONE', us]]);
  verify(day + ' ' + phone, [['PHONE', phone]]);
  verify(phone + ' ' + phone, [['PHONE', phone], ['PHONE', phone]]);
  verify('电话：' + us.replaceAll(' ', '\u00a0'), [['PHONE', us.replaceAll(' ', '\u00a0')]]);
});

check('支持不同书写系统的十进制数字及全角空格', () => {
  for (const value of [
    ['+९१', '९८७६५', '४३२१०'].join(' '),
    ['＋４４', '７４００', '０００００７'].join('\u3000'),
    ['+١', '٢٠٢', '٥٥٥', '٠١٧٣'].join(' '),
    ['+৮৮০', '১৭১২', '৩৪৫৬৭৮'].join(' '),
  ]) verify(value, [['PHONE', value]]);
});

check('关闭个人信息保护不遮盖国内外号码，显式密码仍要保护', () => {
  const contacts = [phone, ...international, ...dialOut, ...local.map(([label, number]) => label + number)];
  verify(contacts.join('\n') + '\npwd=' + value, [['PASSWORD', value]], { personal: false });
});

check('无电话语境的大小、端口范围、编号、金额、裸整数不触发工具占位符', () => {
  for (const line of [
    'Installer size is 73989884 bytes and zip is 128551048',
    'Port range 10000-65535 and code 90074140',
    'Issue #12345678', 'Price is 10000000 RMB', '1234567890', '88888888',
    '10000-65535', '1024-65535', 'Port range 12345-23456',
    '12345678 90074140', '端口范围 10000–65535', 'Zip size 128551048',
  ]) verify(line, []);
});

check('明确分段、显式联系方式和高置信度本地手机号继续脱敏', () => {
  for (const [, number] of local) verify(number, [['PHONE', number]]);
  for (const number of [phone, '86' + phone, ['202','555','0173'].join('-')]) {
    verify(number, [['PHONE', number]]);
  }
  for (const number of ['1234567890', '88888888']) verify('Phone: ' + number, [['PHONE', number]]);
});

check('日期、订单号、版本、时间戳及 ID 内嵌数字不当作电话', () => {
  const order = ['202', '555', '0173'].join('');
  const epoch = ['17', '4032', '4800'].join('');
  verify([
    '日期 2026-12-21 09:45:30，截止 2027/01/04',
    '订单编号 ' + order + '，Order ID: ' + order,
    'timestamp=' + epoch + ' createdAt=' + epoch + '123',
    '版本 v2.1.4+37，build 2026.12.21.1234',
    'tracking_' + dialOut[1] + '_end',
  ].join('\n'), []);
});

check('文件大小、日期、表格、版本、微秒、占比、小数和编号不当作电话', () => {
  for (const line of [
    '-rw-r--r-- 1 me 197609  12345 Dec 24 12:30 a.txt', '-rw-r--r-- 1 me 197609 12345 Dec 24 12:30 a.txt',
    '（2026-12-24）', '(2026-12-24)', '1866-07-27', '（1866-07-27）', '2019—2024 年', '06-06-2026', '6 06-09-2026 206',
    '12345 0.0    1.2', '8.00 12.00 100', '0.69 0.27 0.48', '0 4135980 89', '0   75   395367',
    'grok-4.20-0309', '15:04:05.123456', '12:34:05 1234567 ok', '12345（56.78%）',
    '0-1234567', '0 - 1048575', '100..20000', '10000—65535',
    'PI = 3.14159265359', '0.' + phone, '合计 ' + phone + '.25',
    '订单号：' + phone, 'Order ID: ' + ['202', '555', '0173'].join('-'),
    '批号 100908-177936 5 件', '货号 0112-346-12741 5 件', '编码 0358-707-590-9ab',
  ]) verify(line, []);
});

const split = (...sizes) => {
  let at = 0;
  return sizes.map((size) => phone.slice(at, at += size));
};

check('号码挨着序号、日期、时间、年龄或楼层，仍然正好认出号码', () => {
  const near = [['1. ', ''], ['2026-12-24 ', ''], ['12:30:05 ', ''], ['', ' 2025'], ['', '（2 楼）']];
  const mainland = [phone, split(3, 4, 4).join(' '), split(3, 4, 4).join('-')];
  const joined = [['010', '60000000'].join('-'), ['(021)', '50000000'].join(' ')];
  for (const number of [...mainland, ...joined, '+86 ' + phone, ...dialOut, ['06', '12', '34', '56', '78'].join(' ')]) {
    for (const [before, after] of near) verify(before + number + after, [['PHONE', number]]);
  }
  for (const number of [...mainland, ...joined]) verify('3 ' + number + ' 25岁', [['PHONE', number]]);
  verify([phone, ...dialOut].join(' '), [phone, ...dialOut].map((number) => ['PHONE', number]));
  for (const day of ['2026-12-24', '20261224']) verify('电话：88888888 ' + day, [['PHONE', '88888888']]);
});

check('大陆号码的其他分组、各种横线、JSON 里紧跟换行的号码', () => {
  const samples = [[4, 3, 4], [3, 3, 5], [3, 2, 2, 2, 2]].flatMap((sizes) => [' ', '-'].map((gap) => split(...sizes).join(gap)));
  samples.push(...[...'－—−'].map((dash) => split(3, 4, 4).join(dash)), ['+1', ...split(3, 4, 4)].join(' '));
  for (const number of samples) verify(number, [['PHONE', number]]);
  verify(JSON.stringify('张三\n' + phone + '\t备注'), [['PHONE', phone]]);
  // 写明订单号的，只有带国际区号才算号码。
  for (const number of ['+86 ' + phone, dialOut[0]]) verify('订单号：' + number, [['PHONE', number]]);
});

check('普通网址、参数说明、代码占位和已遮盖内容原样保留', () => {
  for (const text of [
    '接口 https://example.invalid/v1/chat/completions?model=test&sort=desc#token 说明',
    '网页链接 https://example.invalid/reset-password?next=login 及 http://localhost:8787',
    'token 预算 64K，最大 token 数为 8192。token: 1000000, token=512K, tokens=8192',
    '请用密码登录，密码要足够复杂。登录密码是用户设置的。修改密码后重试。',
    '使用密码管理器，输入密码后登录，用口令登录，密码提示在右侧。',
    '密码，用户名，登录时间。口令,长度,备注。修改密码，然后保存设置。',
    'Use password manager. Sign in with password authentication. Use password protection.',
    'config.password = process.env.PASSWORD; obj["pwd"] = getPassword();',
    'const password = prompt("Enter"); user.password = getSecret("id");',
    'The password is required. The token is a word. API key is optional.',
    'token 是计量单位，token: 1.5M, token-count: 5000, max_token=3000',
    'password: string; token: null; apiKey: undefined; token = getToken(); password = form.password;',
    'apiKey = process.env.API_KEY; password: ${PASSWORD}; token={{token}}; pwd=<password>',
    'Authorization: Bearer <token>\nBearer $TOKEN\napi_key: YOUR_API_KEY_HERE',
    'password="${PASSWORD}"\ntoken="***"\nBearer YOUR_TOKEN_HERE\n--password --help',
    'password: ****\napiKey: [API_KEY_1a9f4281_2]\n密钥: [已脱敏]',
    'const token = config.token; if (password === value) return token;',
    '123' + phone + '42 id_' + phone + '_extra',
    'nobody@localhost no-reply@domain test@example',
  ]) verify(text, []);
});

check('重复命中按出现顺序处理，替换内容不再扫描', () => {
  const got = [];
  const out = maskPrivacyText(`${phone} ${mail} ${phone}`, {
    replace(kind, raw) { got.push([kind, raw]); return mail; },
  });
  assert.deepEqual(got, [['PHONE', phone], ['EMAIL', mail], ['PHONE', phone]]);
  assert.equal(out, [mail, mail, mail].join(' '));
});

check('超长无分隔行、坏私钥标记、巨大赋值仍能识别后续凭据', () => {
  const junk = 'a'.repeat(250000) + ' @ ' + 'a.'.repeat(50000) + '\n' + (marker('BEGIN', 'RSA') + '\n').repeat(2000);
  const text = junk + 'pwd=' + opaque.repeat(5000) + ' ' + phone;
  const seen = [];
  const out = maskPrivacyText(text, { replace(kind, raw) { seen.push([kind, raw.length]); return '#'; } });
  assert.deepEqual(seen, [['PASSWORD', opaque.length * 5000], ['PHONE', phone.length]]);
  assert.equal(out, junk + 'pwd=# #');
});

console.log(`隐私文本：${passed}/${passed + failed} 通过`);
if (failed) process.exitCode = 1;
