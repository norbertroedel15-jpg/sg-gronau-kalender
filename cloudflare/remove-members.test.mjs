import { digest } from './passwords.js'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { Miniflare, convertV4MiniflareOptions } from 'miniflare'

test('Teilnehmer entfernen: Rechte, Freigabe der E-Mail, ungültige Sitzungen/Links und keine Übernahme alter Gespräche',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'sg-contacts-'))
 const options={...convertV4MiniflareOptions({modules:[{type:'ESModule',path:resolve('cloudflare/worker.js')},{type:'ESModule',path:resolve('cloudflare/passwords.js')},{type:'ESModule',path:resolve('cloudflare/outlook.js')},{type:'ESModule',path:resolve('shared/recurrence.js')}],compatibilityDate:'2026-11-08',d1Databases:{DB:'contact-db'},bindings:{PASSWORD_PEPPER:'contacts-test-pepper-at-least-32-characters',SETUP_TOKEN:'contacts-test-setup-at-least-32-characters'}}),resourcePersistencePath:dir}
 let mf=new Miniflare(options)
 const req=(path,method='GET',body,cookie,headers={})=>mf.dispatchFetch(`https://calendar.example/api/${path}`,{method,headers:{...(body ? {'Content-Type':'application/json'}:{}),...(cookie ? {Cookie:cookie}:{}),...headers},...(body ? {body:JSON.stringify(body)}:{})})
 async function check(path,method,body,cookie,status) {const r=await req(path,method,body,cookie);assert.equal(r.status,status,await r.clone().text());return r.json()}
 async function login(email,password) {const r=await req('login','POST',{email,password});assert.equal(r.status,200);return r.headers.get('set-cookie').split(';')[0]}
 try {
  const db=await mf.getD1Database('DB')
  for(const file of (await readdir('cloudflare/migrations')).filter(n=>n.endsWith('.sql')).sort()) {
   const sql=await readFile(`cloudflare/migrations/${file}`,'utf8');await db.batch(sql.split(';').filter(s=>s.trim()).map(s=>db.prepare(s)))
  }
  await check('setup','POST',{name:'Admin',email:'admin@example.org',password:'Admin-Passwort-2026',token:'contacts-test-setup-at-least-32-characters'},null,201)
  const admin=await login('admin@example.org','Admin-Passwort-2026')
  await check('users','POST',{name:'Trainer',email:'login-trainer@example.org',password:'Trainer-Passwort-2026'},admin,201)
  let member=await login('login-trainer@example.org','Trainer-Passwort-2026')
  const users=(await check('users','GET',null,admin,200)).users,adminId=users.find(u=>u.role==='admin').id,memberId=users.find(u=>u.role==='member').id
  const email='login-trainer@example.org'
  await check('contacts/me','PUT',{name:'Test Kontakt',team:'AH',position:'Trainer',phone:'',email:'',version:0,shared:true},member,201)
  const event=await check('events','POST',{title:'Termin bleibt erhalten',date:'2026-12-01',time:'18:00',endTime:'19:30',place:'Platz',type:'training'},member,201)
  await check(`messages/${adminId}`,'POST',{body:'Altes privates Gespräch',clientId:crypto.randomUUID()},member,201)
  const previous=await check(`users/${memberId}/invitation`,'POST',{},admin,201)
  const tokenOf=link=>new URLSearchParams(new URL(link.url).hash.slice(1)).get('einladung')
  const confirm={confirm:true,email}
  await check(`users/${memberId}`,'DELETE',confirm,null,401)
  await check(`users/${adminId}`,'DELETE',{confirm:true,email:'admin@example.org'},member,403)
  await check(`users/${adminId}`,'DELETE',{confirm:true,email:'admin@example.org'},admin,400)
  await check(`users/${memberId}`,'DELETE',{...confirm,confirm:false},admin,400)
  await check(`users/${memberId}`,'DELETE',{...confirm,email:'wrong@example.org'},admin,400)
  assert.equal((await req(`users/${memberId}`,'DELETE',confirm,admin,{Origin:'https://evil.example'})).status,403)
  await check(`users/${memberId}`,'DELETE',confirm,admin,200)
  await check('me','GET',null,member,401)
  await check('invitations/check','POST',{token:tokenOf(previous)},null,410)
  assert.ok(!(await check('users','GET',null,admin,200)).users.some(u=>u.id===memberId))
  assert.equal((await check('contacts','GET',null,admin,200)).contacts.length,0)
  assert.ok((await check('events','GET',null,admin,200)).events.some(e=>e.id===event.id))
  assert.equal((await check('messages','GET',null,admin,200)).threads.find(t=>t.id===memberId).name,'Entfernter Teilnehmer')
  assert.equal((await check(`messages/${memberId}`,'GET',null,admin,200)).messages[0].body,'Altes privates Gespräch')
  assert.deepEqual((await check('messages/summary','GET',null,admin,200)).pending,[])
  await check(`users/${memberId}`,'DELETE',confirm,admin,404)
  await check(`users/${memberId}`,'PATCH',{action:'reset-password',password:'Neu-Passwort-2026'},admin,404)
  await check(`users/${memberId}/invitation`,'POST',{},admin,404)
  const replacement=await check('invitations','POST',{name:'Test Teilnehmer neu',email},admin,201)
  const replacementId=(await check('users','GET',null,admin,200)).users.find(u=>u.email===email).id
  assert.notEqual(replacementId,memberId)
  await check('invitations/accept','POST',{token:tokenOf(replacement),password:'Neues-Passwort-2026'},null,200)
  let renewed=await login(email,'Neues-Passwort-2026')
  assert.equal((await check('messages','GET',null,renewed,200)).threads.length,0)
  assert.equal((await check('contacts','GET',null,renewed,200)).contacts.length,0)
  // A suspended active account can also use a new link without deletion.
  await check(`users/${replacementId}`,'PATCH',{action:'disable'},admin,200)
  const r1=await check(`users/${replacementId}/invitation`,'POST',{},admin,201)
  const r2=await check(`users/${replacementId}/invitation`,'POST',{},admin,201)
  await check('invitations/check','POST',{token:tokenOf(r1)},null,410)
  await db.prepare('INSERT INTO rate_limits(key,count,expires) VALUES(?,8,?) ON CONFLICT(key) DO UPDATE SET count=8,expires=excluded.expires').bind(`/api/login:${await digest(email)}`,Date.now()+900000).run()
  await check('invitations/accept','POST',{token:tokenOf(r2),password:'Wieder-Aktiv-2026'},null,200)
  renewed=await login(email,'Wieder-Aktiv-2026')
  await check('me','GET',null,renewed,200)
  await mf.dispose();mf=new Miniflare(options)
  assert.ok(!(await check('users','GET',null,admin,200)).users.some(u=>u.id===memberId))
 } finally {await mf.dispose();await rm(dir,{recursive:true,force:true})}
})
