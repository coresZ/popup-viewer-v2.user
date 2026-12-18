// X 新前端（Vite/Relay + SSR）网络层回归：node tests/xBridge.test.mjs
// 2026-11 起 status 页 HTML 里直接内嵌 TweetDetail 原始响应与 operation 的 queryId／变量模板，
// 这里验证从 HTML 里把它们解出来（不依赖浏览器与登录态）。

import assert from 'node:assert/strict';
import {
  extractThreadPayload,
  extractTweetResultPayload,
  extractRelayOperation,
  templateVariables
} from '../src/x/xBridge.js';

let passed = 0;
function check(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`  ok  ${name}`);
  } catch (err) {
    console.error(`FAIL  ${name}\n      ${err.message}`);
    process.exitCode = 1;
  }
}

/** 把 JSON 变成内联 <script> 里的 JS 字符串字面量内容（转义引号，不带外层引号） */
const jsStringBody = (value) => JSON.stringify(JSON.stringify(value)).slice(1, -1);

const QUERY_ID = 'A'.repeat(22);

const threadJson = {
  data: {
    threaded_conversation_with_injections_v2: {
      instructions: [{ entries: [{ entry_id: 'tweet-20' }] }]
    }
  }
};

const articleJson = { data: { tweet_result_by_rest_id: { rest_id: '20' } } };

const html = [
  '<html><head><script>',
  '$R[1]={kind:"Result.Ok",value:"' + jsStringBody(articleJson) + '"}',
  '</script><script>',
  '$R[2]={kind:"Result.Ok",value:"' + jsStringBody(threadJson) + '"}',
  '</script><script>',
  '$R[3]={kind:0,requestId:1,key:"' +
    QUERY_ID +
    jsStringBody({ focalTweetId: '20', withFocalTweet: true }) +
    '",name:"TweetDetail"}',
  '</script></head><body></body></html>'
].join('');

// 2026-12 起 TurboStream 的 Result.Ok 改成数字 kind:0
const numericHtml = [
  '<html><head><script>',
  '$R[1]={kind:0,value:"' + jsStringBody(articleJson) + '"}',
  '</script><script>',
  '$R[2]={kind:0,value:"' + jsStringBody(threadJson) + '"}',
  '</script></head></html>'
].join('');

console.log('xBridge');

check('从 SSR 内嵌响应里取出 TweetDetail（含转义 JSON）', () => {
  const payload = extractThreadPayload(html);
  assert.ok(payload);
  assert.ok(payload.data.threaded_conversation_with_injections_v2);
});

check('从 SSR 内嵌响应里取出 TweetResultByRestId', () => {
  const payload = extractTweetResultPayload(html);
  assert.ok(payload);
  assert.equal(payload.data.tweet_result_by_rest_id.rest_id, '20');
});

check('从 dehydrated key 里取出 queryId 与变量模板', () => {
  const operation = extractRelayOperation(html, 'TweetDetail');
  assert.ok(operation);
  assert.equal(operation.queryId, QUERY_ID);
  assert.equal(operation.variables.focalTweetId, '20');
  assert.equal(operation.variables.withFocalTweet, true);
});

check('2026-12 新序列化：数字 kind:0 的 SSR 内嵌响应也能取出', () => {
  assert.ok(extractThreadPayload(numericHtml)?.data?.threaded_conversation_with_injections_v2);
  assert.equal(extractTweetResultPayload(numericHtml)?.data?.tweet_result_by_rest_id?.rest_id, '20');
});

check('不匹配的 operation 名 / 空 HTML 返回 null', () => {
  assert.equal(extractRelayOperation(html, 'HomeTimeline'), null);
  assert.equal(extractThreadPayload(''), null);
  assert.equal(extractTweetResultPayload('<html></html>'), null);
});

check('内联 JSON 损坏时不抛错', () => {
  const broken = '<script>kind:"Result.Ok",value:"{\\"data\\":"</script>';
  assert.equal(extractThreadPayload(broken), null);
});

check('从捕获模板的 GET query / POST body 里恢复 variables', () => {
  const getVars = templateVariables({
    url: 'https://x.com/i/api/graphql/abc/TweetDetail?variables=' + encodeURIComponent(JSON.stringify({ withFocalTweet: true })),
    method: 'GET'
  });
  assert.equal(getVars.withFocalTweet, true);
  const postVars = templateVariables({ url: 'https://x.com/i/api/graphql/abc/X', body: JSON.stringify({ variables: { tweet_id: '1' } }) });
  assert.equal(postVars.tweet_id, '1');
  assert.equal(templateVariables({ url: 'x', body: 'not json' }), null);
});

console.log(`\n${passed} passed${process.exitCode ? ', some failed' : ''}`);
