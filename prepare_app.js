// Runs inside a checkout of the app, on GitHub's machine only. Makes the test
// build look-only: the app talks to the live database, so every write, sign-up
// and SMS code is refused inside the app before it reaches the network.
const fs = require('fs');
const f = 'src/lib/supabase.js';
let s = fs.readFileSync(f, 'utf8');
const needle = 'createClient(supabaseUrl, supabaseAnonKey, {';
if (s.split(needle).length !== 2) throw new Error('createClient call not found: refusing to build');
s = s.replace(needle, needle + '\n  global: { fetch: lookOnlyFetch },');
s += `
const READ_RPCS = ['am_i_admin', 'get_seller_profile'];
function lookOnlyFetch(input, init) {
  const url = typeof input === 'string' ? input : input.url;
  const method = String((init && init.method) || (input && input.method) || 'GET').toUpperCase();
  const isRead = method === 'GET' || method === 'HEAD';
  const isReadRpc = READ_RPCS.some((name) => url.endsWith('/rest/v1/rpc/' + name));
  if ((isRead && !url.includes('/auth/v1/')) || isReadRpc) return fetch(input, init);
  return Promise.resolve(
    new Response(JSON.stringify({ message: 'Test build: writing is switched off', code: 'test_build' }), {
      status: 403,
      headers: { 'Content-Type': 'application/json' },
    })
  );
}
`;
fs.writeFileSync(f, s);
// Without this the test build would download the published update and test
// that instead of this branch. Reloading (language change) still works.
const app = JSON.parse(fs.readFileSync('app.json', 'utf8'));
app.expo.updates = { ...app.expo.updates, checkAutomatically: 'NEVER' };
fs.writeFileSync('app.json', JSON.stringify(app, null, 2));
console.log('Look-only build prepared');
