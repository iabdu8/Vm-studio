import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';

const fixture = JSON.parse(readFileSync(new URL('./fixtures/production-authorization-schema.json', import.meta.url), 'utf8').replace(/^\uFEFF/, ''));
const migration = readFileSync(new URL('../database/migrations/048_identity_authorization_core.sql', import.meta.url), 'utf8');
const db = new PGlite();
const quote = s => `"${s.replaceAll('"', '""')}"`;
const uuid = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const company = uuid(1), foreignCompany = uuid(2);
const branches = [11, 12, 13, 14, 15].map(uuid);
const actors = { head: uuid(21), area: uuid(22), store: uuid(23), vm: uuid(24), admin: uuid(25) };

async function asUser(id, callback, role = 'authenticated') {
  await db.exec(`set role ${role};`);
  await db.query("select set_config('request.jwt.claim.sub',$1,false)", [id || '']);
  try { return await callback(); }
  finally { await db.exec('reset role;'); await db.query("select set_config('request.jwt.claim.sub','',false)"); }
}
async function denial(sql, args = []) {
  await assert.rejects(db.query(sql, args), error => error.code === '42501' || error.code === 'P0001');
}
async function test(name, callback) {
  await callback();
  console.log(`ok - isolated PostgreSQL: ${name}`);
}
async function signup(n, confirmed = true) {
  const id = uuid(n);
  await db.query('insert into auth.users(id,email,email_confirmed_at,raw_user_meta_data) values($1,$2,$3,$4)',
    [id, `test-${n}@example.invalid`, confirmed ? new Date().toISOString() : null, { full_name: 'TEST E2E' }]);
  return id;
}
async function invite(code, role, allowed = [branches[0]], extra = {}) {
  return (await db.query('insert into public.invites(company_id,code,role,branch_ids,region,expires_at,used_by,used_at) values($1,$2,$3,$4,$5,$6,$7,$8) returning id',
    [company, code, role, allowed, extra.region || null, extra.expiry === null ? null : extra.expiry || new Date(Date.now() + 86400000).toISOString(), extra.usedBy || null, extra.usedBy ? new Date().toISOString() : null])).rows[0].id;
}

try {
  await db.exec(`create role anon; create role authenticated; create role service_role bypassrls;
    create schema auth;
    create table auth.users(id uuid primary key,email text,email_confirmed_at timestamptz,raw_user_meta_data jsonb);
    create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid $$;
    grant usage on schema auth,public to anon,authenticated,service_role;
    create function public.uuid_generate_v4() returns uuid language sql as $$ select gen_random_uuid() $$;
    set check_function_bodies=off;`);
  const tables = [...new Set(fixture.columns.map(c => c.table_name))];
  for (const table of tables) {
    const cols = fixture.columns.filter(c => c.table_name === table).map(c => `${quote(c.column_name)} ${c.udt_name.startsWith('_') ? `${c.udt_name.slice(1)}[]` : c.udt_name}${c.column_default ? ` default ${c.column_default}` : ''}${c.is_nullable === 'NO' ? ' not null' : ''}`);
    await db.exec(`create table public.${quote(table)}(${cols.join(',')});`);
  }
  for (const c of [...fixture.constraints].sort((a, b) => Number(a.type === 'f') - Number(b.type === 'f'))) await db.exec(`alter table public.${quote(c.table)} add constraint ${quote(c.name)} ${c.definition};`);
  for (const f of fixture.functions) await db.exec(f.definition);
  await db.exec('set check_function_bodies=on;');
  for (const table of tables) await db.exec(`alter table public.${quote(table)} enable row level security; grant all on public.${quote(table)} to anon,authenticated,service_role;`);
  for (const p of fixture.policies) {
    const roles = Array.isArray(p.roles) ? p.roles : p.roles.replace(/[{}]/g, '').split(',');
    await db.exec(`create policy ${quote(p.policyname)} on public.${quote(p.tablename)} as ${p.permissive} for ${p.cmd} to ${roles.join(',')}${p.qual ? ` using(${p.qual})` : ''}${p.with_check ? ` with check(${p.with_check})` : ''};`);
  }
  for (const t of fixture.triggers) await db.exec(t.definition);
  await db.exec('create trigger on_auth_user_created after insert on auth.users for each row execute function public.handle_new_user();');
  await db.query('insert into companies(id,name,slug) values($1,$2,$3),($4,$5,$6)', [company, 'TEST E2E A', 'test-a', foreignCompany, 'TEST E2E B', 'test-b']);
  for (let j = 0; j < branches.length; j++) await db.query('insert into branches(id,company_id,name,region) values($1,$2,$3,$4)', [branches[j], j === 4 ? foreignCompany : company, `TEST E2E branch ${j}`, j < 2 ? 'West' : 'East']);
  for (const [key, id] of Object.entries(actors)) {
    await signup(Number(id.slice(-12)));
    await db.query('update profiles set role=$1,company_id=$2,branch_id=$3,is_active=true where id=$4',
      [key === 'head' ? 'manager' : key === 'area' ? 'area_manager' : key === 'store' ? 'store_manager' : key === 'admin' ? 'super_admin' : 'vm', key === 'admin' ? null : company, key === 'store' || key === 'vm' ? branches[0] : null, id]);
  }
  await db.query('insert into manager_branches(manager_id,branch_id) select $1,unnest($2::uuid[])', [actors.area, branches.slice(0, 3)]);
  await test('baseline reproduces Head escalation before fix', async () => {
    await asUser(actors.head, () => db.query("update profiles set role='super_admin' where id=$1", [actors.head]));
    assert.equal((await db.query('select role from profiles where id=$1', [actors.head])).rows[0].role, 'super_admin');
    await db.query("update profiles set role='manager' where id=$1", [actors.head]);
  });
  await test('baseline reproduces Area self-assignment before fix', async () => {
    await asUser(actors.area, () => db.query('insert into manager_branches(manager_id,branch_id) values($1,$2)', [actors.area, branches[3]]));
    await db.query('delete from manager_branches where manager_id=$1 and branch_id=$2', [actors.area, branches[3]]);
  });
  const deferredBefore = (await db.query("select tablename,policyname,qual,with_check from pg_policies where schemaname='public' and tablename not in ('profiles','companies','manager_branches','invites') order by tablename,policyname")).rows;
  await db.exec(migration);
  await test('deferred resource policies remain unchanged', async () => {
    assert.deepEqual((await db.query("select tablename,policyname,qual,with_check from pg_policies where schemaname='public' and tablename not in ('profiles','companies','manager_branches','invites') order by tablename,policyname")).rows, deferredBefore);
  });
  for (const role of ['head', 'area', 'store', 'vm']) await test(`${role}: direct sensitive-field tampering and administrative RPC denied`, async () => {
    await asUser(actors[role], async () => {
      for (const [field, value] of Object.entries({ role: 'super_admin', company_id: foreignCompany, branch_id: branches[4], is_active: false, region_id: null, is_branch_manager: true })) {
        await denial(`update profiles set ${field}=$1 where id=$2`, [value, actors[role]]);
      }
      await denial('select admin_update_profile($1,$2)', [actors[role], { role: 'super_admin' }]);
      await db.query('update profiles set full_name=$1 where id=$2', ['TEST E2E renamed', actors[role]]);
    });
  });
  await test('row guard still blocks Head when table privilege accidentally reappears', async () => {
    await db.exec('grant update on profiles to authenticated;');
    await asUser(actors.head, () => denial("update profiles set role='super_admin' where id=$1", [actors.head]));
    await db.exec('revoke update on profiles from authenticated; grant update(full_name,avatar_initials,employee_id,avatar_url) on profiles to authenticated;');
  });
  await test('Area direct branch INSERT/UPDATE/DELETE and admin RPC denied', async () => {
    await asUser(actors.area, async () => {
      for (const b of [branches[3], branches[4]]) await denial('insert into manager_branches(manager_id,branch_id) values($1,$2)', [actors.area, b]);
      await denial('insert into manager_branches(manager_id,branch_id) values($1,$2)', [actors.head, branches[0]]);
      await denial('update manager_branches set branch_id=$1 where manager_id=$2', [branches[3], actors.area]);
      await denial('delete from manager_branches where manager_id=$1', [actors.area]);
      await denial('select admin_set_manager_branches($1,$2)', [actors.area, [branches[3]]]);
    });
  });
  await test('Super Admin validated profile and atomic branch workflow', async () => {
    await asUser(actors.admin, async () => {
      await db.query('select admin_update_profile($1,$2)', [actors.vm, { branch_id: branches[1] }]);
      await denial('select admin_update_profile($1,$2)', [actors.vm, { branch_id: branches[4] }]);
      await denial('select admin_update_profile($1,$2)', [actors.admin, { role: 'manager' }]);
      await db.query('select admin_set_manager_branches($1,$2)', [actors.area, branches.slice(0, 3)]);
      await denial('select admin_set_manager_branches($1,$2)', [actors.area, [branches[4]]]);
    });
    assert.equal((await db.query('select count(*)::int n from manager_branches where manager_id=$1', [actors.area])).rows[0].n, 3);
  });
  await test('anonymous arbitrary company RPC denied; no company-list access', async () => {
    await asUser(null, async () => {
      for (const id of [company, foreignCompany]) {
        await denial('select * from lookup_active_branches($1)', [id]);
        await denial('select * from lookup_regions($1)', [id]);
        await denial('select * from lookup_branches_by_region($1,$2)', [id, 'West']);
      }
      await denial('select id from companies');
    }, 'anon');
  });
  await test('company credentials hidden from ordinary users; admin RPC retained', async () => {
    await asUser(actors.vm, async () => {
      await denial('select vmc_invite_code from companies');
      await denial('select admin_list_companies()');
      assert.equal((await db.query('select id,name from companies')).rows.length, 1);
    });
    await asUser(actors.admin, async () => assert.equal((await db.query('select admin_list_companies() as value')).rows[0].value.length, 2));
  });
  await invite('TEST-VALID', 'area_manager', branches.slice(0, 2), { region: 'West' });
  await invite('TEST-EXPIRED', 'vm', [branches[0]], { expiry: '2020-01-01' });
  await invite('TEST-USED', 'vm', [branches[0]], { usedBy: actors.vm });
  await invite('TEST-NO-EXPIRY', 'vm', [branches[0]], { expiry: null });
  await db.query('update companies set vmc_invite_code=$1 where id=$2', ['TEST-SHARED', company]);
  await test('single-use only: shared company codes and invites without expiration rejected', async () => {
    await asUser(null, async () => {
      for (const code of ['TEST-SHARED', 'TEST-NO-EXPIRY']) {
        for (const rpc of ['lookup_company_by_code', 'lookup_scoped_invite', 'lookup_enrollment_branches', 'lookup_enrollment_regions']) {
          assert.equal((await db.query(`select * from ${rpc}($1)`, [code])).rows.length, 0);
        }
      }
    }, 'anon');
    const id = await signup(37);
    await asUser(id, async () => {
      for (const code of ['TEST-SHARED', 'TEST-NO-EXPIRY']) await denial('select * from complete_profile_from_invite($1,$2)', [code, branches[0]]);
    });
  });
  await test('anonymous valid enrollment lookup has minimal intended scope', async () => {
    await asUser(null, async () => {
      const rows = (await db.query('select * from lookup_enrollment_branches($1)', ['TEST-VALID'])).rows;
      assert.equal(rows.length, 2);
      assert.deepEqual(Object.keys(rows[0]).sort(), ['id', 'name', 'region']);
      for (const code of ['INVALID', 'TEST-EXPIRED', 'TEST-USED']) assert.equal((await db.query('select * from lookup_enrollment_branches($1)', [code])).rows.length, 0);
    }, 'anon');
  });
  const enrollee = await signup(31);
  await test('invalid/used/expired and out-of-scope enrollment rejected atomically', async () => {
    await asUser(enrollee, async () => {
      for (const code of ['INVALID', 'TEST-EXPIRED', 'TEST-USED']) await denial('select complete_profile_from_invite($1,$2)', [code, branches[0]]);
      await denial('select complete_profile_from_invite($1,null,$2)', ['TEST-VALID', [branches[4]]]);
      await denial('select complete_profile_from_invite($1,null,$2)', ['TEST-VALID', [branches[3]]]);
    });
    assert.equal((await db.query('select company_id from profiles where id=$1', [enrollee])).rows[0].company_id, null);
  });
  await test('confirmed first-login activation succeeds with exact invite role/company/branches', async () => {
    await asUser(enrollee, async () => {
      const p = (await db.query('select * from complete_profile_from_invite($1,null,$2)', ['TEST-VALID', branches.slice(0, 2)])).rows[0];
      assert.equal(p.role, 'area_manager'); assert.equal(p.company_id, company); assert.equal(p.branch_id, null); assert.equal(p.is_active, true);
    });
    assert.equal((await db.query('select count(*)::int n from manager_branches where manager_id=$1', [enrollee])).rows[0].n, 2);
  });
  await test('used invite cannot enroll second user; existing Head cannot rebind', async () => {
    const second = await signup(32);
    await asUser(second, () => denial('select complete_profile_from_invite($1,null,$2)', ['TEST-VALID', [branches[0]]]));
    await invite('TEST-HEAD', 'manager', null);
    await asUser(actors.head, () => denial('select complete_profile_from_invite($1)', ['TEST-HEAD']));
  });
  await test('email confirmation enforced before activation', async () => {
    const unconfirmed = await signup(33, false); await invite('TEST-MAIL', 'vm');
    await asUser(unconfirmed, () => denial('select complete_profile_from_invite($1,$2)', ['TEST-MAIL', branches[0]]));
  });
  await test('Store/VM and Head single-use invites assign only authoritative fields', async () => {
    for (const [n, role] of [[34, 'vm'], [35, 'store_manager'], [36, 'manager']]) {
      const id = await signup(n), code = `TEST-${n}`; await invite(code, role, role === 'manager' ? null : [branches[0]]);
      await asUser(id, async () => {
        const p = (await db.query('select * from complete_profile_from_invite($1,$2)', [code, role === 'manager' ? null : branches[0]])).rows[0];
        assert.equal(p.role, role); assert.equal(p.company_id, company); assert.equal(p.branch_id, role === 'manager' ? null : branches[0]);
      });
    }
  });
  await test('real-role regression model: Area retains exactly three branches and profile access', async () => {
    await asUser(actors.area, async () => {
      assert.equal((await db.query('select * from profiles where id=$1', [actors.area])).rows.length, 1);
      assert.equal((await db.query('select * from manager_branches where manager_id=$1', [actors.area])).rows.length, 3);
      assert.equal((await db.query('select * from lookup_active_branches($1)', [company])).rows.length, 3);
      assert.equal((await db.query('select * from lookup_active_branches($1)', [foreignCompany])).rows.length, 0);
    });
  });
  if (process.env.BATCH1_ROLLBACK_FILE) await test('snapshot rollback restores definitions, policies and direct grants', async () => {
    await db.exec(readFileSync(process.env.BATCH1_ROLLBACK_FILE, 'utf8'));
    assert.equal((await db.query("select count(*)::int n from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname='public' and p.proname like 'core_%'")).rows[0].n, 0);
    await asUser(actors.head, () => db.query("update profiles set role='super_admin' where id=$1", [actors.head]));
    await db.query("update profiles set role='manager' where id=$1", [actors.head]);
    await asUser(actors.area, () => db.query('insert into manager_branches(manager_id,branch_id) values($1,$2)', [actors.area, branches[3]]));
    await db.query('delete from manager_branches where manager_id=$1 and branch_id=$2', [actors.area, branches[3]]);
    assert.equal((await db.query("select count(*)::int n from pg_policies where schemaname='public' and tablename in ('profiles','companies','manager_branches','invites')")).rows[0].n, 12);
  });
} catch (error) {
  console.error(`Identity core test failed: ${error.code || error.name}: ${error.message}`);
  process.exitCode = 1;
} finally { await db.close(); }
