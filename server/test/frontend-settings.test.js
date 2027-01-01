import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { computed, reactive, ref, watch, nextTick, effectScope } from 'vue';
import { toLocalInput } from '../../web/src/lib/mailbox-edit.js';

// Execute the view's setup functions with Vue reactivity, deferred API calls
// and no DOM. Intentionally let stale responses finish after the new ones.
const source = readFileSync(new URL('../../web/src/views/SettingsView.vue', import.meta.url), 'utf8');
const setup = source.slice(source.indexOf('const route = useRoute();'), source.indexOf('onMounted(refreshAll);'));
function fixture(t) {
  const requests = [];
  const state = reactive({ mailboxes: ['a', 'b'].map(id => ({ id, permission: 'manage', expires_at: null })), session: { userId: 'owner' } });
  const context = {
    computed, reactive, ref, watch, toLocalInput, appState: state, useRouter: () => ({}),
    useRoute: () => reactive({ params: { tab: 'mailbox' } }), UserRound: {}, Mail: {}, Bot: {}, KeyRound: {},
    toast() {}, toastError: error => assert.fail(error),
    api: (path, options) => new Promise(resolve => requests.push({ path, options, resolve }))
  };
  const scope = effectScope();
  t.after(() => scope.stop());
  const create = new Function(...Object.keys(context), `${setup}
    return { activeMailboxId, loadMailboxData, members, memberOwner, bindings, aliases, aliasForm, addAlias,
      bindCode, createBindCode, memberToRemove, updateMemberPermission, removeMember, loading };`);
  const view = scope.run(() => create(...Object.values(context)));
  const respond = (start, id) => {
    const rows = requests.slice(start, start + 4);
    assert.equal(rows[0].path, `/api/mailboxes/${id}/aliases`);
    rows[0].resolve([{ id }]);
    rows[1].resolve(['example.test']);
    rows[2].resolve([{ id }]);
    rows[3].resolve({ members: [{ user_id: 'shared', permission: 'read', id }], owner: { id } });
  };
  return { ...view, requests, respond };
}

test('late mailbox responses and actions cannot replace the new selection or edit a stale member', async t => {
  const v = fixture(t);
  const first = v.loadMailboxData();
  v.activeMailboxId.value = 'b';
  await nextTick();
  v.respond(4, 'b');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(v.loading.value, false);
  v.respond(0, 'a');
  await first;
  for (const rows of [v.aliases, v.members, v.bindings]) assert.equal(rows.value[0].id, 'b');
  assert.equal(v.memberOwner.value.id, 'b');
  const stale = v.members.value[0];
  v.memberToRemove.value = stale;
  Object.assign(v.aliasForm, { localPart: 'fixture', domain: 'example.test' });
  const alias = v.addAlias();
  const code = v.createBindCode();
  v.activeMailboxId.value = 'a';
  await nextTick();
  assert.equal(v.memberToRemove.value, null);
  assert.deepEqual(v.members.value, []);
  v.respond(10, 'a');
  await new Promise(resolve => setImmediate(resolve));
  v.requests[8].resolve({ id: 'old-alias' });
  v.requests[9].resolve({ code: 'old-code' });
  await Promise.all([alias, code]);
  assert.equal(v.bindCode.value, null);
  assert.deepEqual(v.aliases.value, [{ id: 'a' }]);
  await v.updateMemberPermission(stale, 'manage');
  v.memberToRemove.value = stale;
  await v.removeMember();
  assert.equal(v.requests.length, 14, 'No stale PATCH or DELETE');
});

test('an older reload for the same mailbox does not reset the newer request or its loading flag', async t => {
  const v = fixture(t);
  const old = v.loadMailboxData();
  const latest = v.loadMailboxData();
  v.respond(0, 'a');
  await old;
  assert.equal(v.loading.value, true);
  assert.deepEqual(v.members.value, []);
  v.respond(4, 'a');
  await latest;
  assert.equal(v.loading.value, false);
  assert.equal(v.members.value[0].id, 'a');
});
