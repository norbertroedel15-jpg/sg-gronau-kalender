import { outlookRoute } from './outlook.js'
import { weeklyDates } from '../shared/recurrence.js'
import { digest, equalSecret, passwordHash, passwordMatches, randomToken } from './passwords.js'

const DAY = 86400000
const userColumns = 'id,email,name,role,disabled'
function fail(status, message) { throw Object.assign(new Error(message), { status }) }
function send(status, body, extra = {}) {
  return Response.json(body, { status, headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'same-origin', ...extra } })
}
async function json(request) {
  const reader = request.body?.getReader()
  if (!reader) fail(400, 'Eingabe fehlt.')
  let bytes = 0, text = ''; const decoder = new TextDecoder()
  try {
    for (;;) {
      const { done, value } = await reader.read(); if (done) break
      bytes += value.length
      if (bytes > 16384) { await reader.cancel(); fail(413, 'Eingabe zu groß.') }
      text += decoder.decode(value, { stream: true })
    }
    text += decoder.decode()
  } finally { reader.releaseLock() }
  let result
  try { result = JSON.parse(text) } catch { fail(400, 'Ungültige Eingabe.') }
  if (!result || typeof result !== 'object' || Array.isArray(result)) fail(400, 'Ungültige Eingabe.')
  return result
}
function validPassword(p) { return typeof p === 'string' && p.length >= 12 && p.length <= 128 }
function validIdentity(b) {
  return typeof b.email === 'string' && b.email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(b.email.trim()) && typeof b.name === 'string' && b.name.trim().length > 0 && b.name.length <= 100
}
function validUser(b) { return validIdentity(b) && validPassword(b.password) }
async function eventData(b, db, previousType = null) {
  const fields = ['title','date','time','endTime','place','type']
  if (!fields.every(k => typeof b[k] === 'string' && b[k].length <= (k === 'title' || k === 'place' ? 200 : k === 'type' ? 64 : 20))) fail(400, 'Bitte alle Terminfelder ausfüllen.')
  if (!b.title.trim() || !b.place.trim() || !/^\d{4}-\d{2}-\d{2}$/.test(b.date) || !Number.isFinite(Date.parse(b.date)) || new Date(`${b.date}T12:00:00Z`).toISOString().slice(0,10) !== b.date || ![b.time,b.endTime].every(t => /^([01]\d|2[0-3]):[0-5]\d$/.test(t)) || b.endTime <= b.time) fail(400, 'Datum und Uhrzeiten prüfen. Das Ende muss nach dem Beginn liegen.')
  const type = await db.prepare('SELECT enabled FROM event_types WHERE id=?').bind(b.type).first()
  if (!type || (!type.enabled && b.type !== previousType)) fail(400, 'Bitte eine verfügbare Terminart wählen.')
  return fields.map(k => b[k].trim())
}
function cookie(request, value, seconds) {
  return `sg_session=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${seconds}${new URL(request.url).protocol === 'https:' ? '; Secure' : ''}`
}
async function rateLimit(db, key, max) {
  const now = Date.now()
  const row = await db.prepare(`INSERT INTO rate_limits(key,count,expires) VALUES(?,1,?)
    ON CONFLICT(key) DO UPDATE SET count=CASE WHEN expires<=? THEN 1 ELSE count+1 END,
    expires=CASE WHEN expires<=? THEN excluded.expires ELSE expires END RETURNING count`).bind(key,now+900000,now,now).first()
  if (row.count > max) fail(429, 'Zu viele Versuche. Bitte in 15 Minuten erneut versuchen.')
}
const invitationError = 'Dieser Einladungslink ist ungültig, abgelaufen oder wurde bereits verwendet. Bitte die Vereinsverwaltung um einen neuen Link bitten.'
async function findInvitation(db, token) {
  if (typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token)) fail(410, invitationError)
  const hashed = await digest(token)
  const invitation = await db.prepare(`SELECT i.user_id,i.auth_version,i.expires,u.name,u.email
    FROM invitations i JOIN users u ON u.id=i.user_id
    WHERE i.token_hash=? AND i.expires>? AND u.deleted_at IS NULL AND u.auth_version=i.auth_version`).bind(hashed,Date.now()).first()
  if (!invitation) fail(410, invitationError)
  return {...invitation, hashed}
}
function invitationResult(request, token, expires) {
  // A fragment stays out of HTTP access logs and referrers. Never persist the raw token.
  return {url:`${new URL(request.url).origin}/#einladung=${token}`,expires}
}
function typeData(body) {
  if (typeof body.name !== 'string' || !body.name.trim() || body.name.length > 60 || typeof body.color !== 'string' || !/^#[0-9a-f]{6}$/i.test(body.color)) fail(400,'Bitte Name (bis 60 Zeichen) und eine gültige Farbe angeben.')
  const name = body.name.normalize('NFKC').trim().replace(/\s+/g,' ')
  if (name.length > 60 || [...name].some(c=>c.charCodeAt(0)<32 || c.charCodeAt(0)===127)) fail(400,'Bitte einen gültigen Namen angeben.')
  return [name,name.toLocaleLowerCase('de-DE'),body.color.toLowerCase()]
}
function eventNoticeStatements(db,eventId,user,seriesId=null,count=1,until='') {
  return [
    db.prepare(`INSERT INTO event_notices(id,event_id,series_id,title,type_name,color,date,time,end_time,place,occurrence_count,until_date,created_by,created_at)
      SELECT e.id,e.id,?,e.title,t.name,t.color,e.date,e.time,e.endTime,e.place,?,?,?,?
      FROM events e JOIN event_types t ON t.id=e.type WHERE e.id=?`).bind(seriesId,count,until,user.name,Date.now(),eventId),
    db.prepare(`INSERT INTO event_notice_recipients(notice_id,user_id)
      SELECT n.id,u.id FROM event_notices n CROSS JOIN users u WHERE n.id=? AND u.disabled=0 AND u.deleted_at IS NULL AND u.id<>?`).bind(eventId,user.id)
  ]
}
async function handle(request, env) {
  const url = new URL(request.url), path = url.pathname
  if (path === '/api/version' && request.method === 'GET') return send(200, {release:'contacts-v2'})
  if (!path.startsWith('/api/')) {
    const response = await env.ASSETS.fetch(request)
    if (!response.headers.get('Content-Type')?.includes('text/html')) return response
    const headers = new Headers(response.headers)
    headers.set('Cache-Control','no-store')
    headers.set('X-Calendar-Release','contacts-v2')
    return new Response(response.body,{status:response.status,statusText:response.statusText,headers})
  }
  if (!env.DB || !env.PASSWORD_PEPPER || env.PASSWORD_PEPPER.length < 32) fail(503, 'Der Kalender ist noch nicht vollständig eingerichtet.')
  const db = env.DB.withSession('first-primary')
  if (!['GET','HEAD'].includes(request.method)) {
    if (request.headers.get('Origin') && request.headers.get('Origin') !== url.origin) fail(403, 'Anfrage stammt von einer anderen Website.')
    if (request.headers.get('Sec-Fetch-Site') === 'cross-site') fail(403, 'Anfrage stammt von einer anderen Website.')
    if (request.headers.get('Content-Type')?.split(';')[0].trim() !== 'application/json') fail(415, 'JSON erforderlich.')
  }
  if (path === '/api/setup' && request.method === 'GET') {
    const row = await db.prepare('SELECT id FROM users LIMIT 1').first()
    return send(200, { available: !row && Boolean(env.SETUP_TOKEN?.length >= 32) })
  }
  if ((path === '/api/login' || path === '/api/setup') && request.method === 'POST') {
    // D1 keeps limits across isolates/redeploys. Hash identifiers before storing them.
    const ip = request.headers.get('CF-Connecting-IP') || 'local'
    await rateLimit(db, `ip:${await digest(ip)}`, 50)
    const b = await json(request)
    const email = typeof b.email === 'string' ? b.email.trim().toLowerCase() : ''
    if (email.length > 254) fail(400, 'E-Mail zu lang.')
    await rateLimit(db, `${path}:${await digest(email)}`, 8)
    if (path === '/api/setup') {
      if (!env.SETUP_TOKEN || env.SETUP_TOKEN.length < 32 || typeof b.token !== 'string' || b.token.length > 256 || !(await equalSecret(b.token, env.SETUP_TOKEN))) fail(403, 'Einrichtungscode stimmt nicht.')
      if (!validUser(b)) fail(400, 'Name, gültige E-Mail und Passwort mit 12–128 Zeichen erforderlich.')
      if (await db.prepare('SELECT id FROM users LIMIT 1').first()) fail(409, 'Der Kalender wurde bereits eingerichtet.')
      const hashed = await passwordHash(b.password, env.PASSWORD_PEPPER)
      // A single SQL statement prevents two first administrators from racing.
      const result = await db.prepare("INSERT INTO users(email,name,password,role) SELECT ?,?,?,'admin' WHERE NOT EXISTS(SELECT 1 FROM users)").bind(email,b.name.trim(),hashed).run()
      if (!result.meta.changes) fail(409, 'Der Kalender wurde bereits eingerichtet.')
      return send(201, { ok: true })
    }
    const found = await db.prepare('SELECT * FROM users WHERE email=? AND deleted_at IS NULL').bind(email).first()
    const matches = await passwordMatches(typeof b.password === 'string' && b.password.length <= 128 ? b.password : '', found?.password, env.PASSWORD_PEPPER)
    if (!found || found.disabled || !matches) fail(401, 'E-Mail oder Passwort stimmt nicht.')
    const now = Date.now(), token = randomToken()
    await db.batch([
      db.prepare('DELETE FROM sessions WHERE expires<=?').bind(now),
      db.prepare('DELETE FROM rate_limits WHERE expires<=?').bind(now),
      db.prepare('INSERT INTO sessions(token,user_id,auth_version,expires) VALUES(?,?,?,?)').bind(await digest(token),found.id,found.auth_version,now+DAY)
    ])
    return send(200, { user: { id:found.id,email:found.email,name:found.name,role:found.role } }, { 'Set-Cookie':cookie(request,token,86400) })
  }
  if (['/api/invitations/check','/api/invitations/accept'].includes(path) && request.method === 'POST') {
    await rateLimit(db, `invite-ip:${await digest(request.headers.get('CF-Connecting-IP') || 'local')}`, 60)
    const b = await json(request)
    const invite = await findInvitation(db,b.token)
    if (path === '/api/invitations/check') return send(200,{name:invite.name,email:invite.email,expires:invite.expires})
    if (!validPassword(b.password)) fail(400,'Bitte ein Passwort mit 12–128 Zeichen wählen.')
    const hashed = await passwordHash(b.password,env.PASSWORD_PEPPER)
    // D1 batch is transactional. Revalidate the token, expiry and account version
    // in the UPDATE after hashing, so only one parallel acceptance can succeed.
    const results = await db.batch([
      db.prepare(`UPDATE users SET password=?,disabled=0,auth_version=auth_version+1
        WHERE id=? AND auth_version=? AND deleted_at IS NULL AND EXISTS(
          SELECT 1 FROM invitations WHERE user_id=users.id AND token_hash=? AND expires>?
          AND auth_version=users.auth_version)`).bind(hashed,invite.user_id,invite.auth_version,invite.hashed,Date.now()),
      db.prepare('DELETE FROM sessions WHERE user_id=? AND auth_version!=(SELECT auth_version FROM users WHERE id=?)').bind(invite.user_id,invite.user_id),
      db.prepare('DELETE FROM invitations WHERE token_hash=?').bind(invite.hashed),
      db.prepare('DELETE FROM rate_limits WHERE key=?').bind(`/api/login:${await digest(invite.email.toLowerCase())}`)
    ])
    if (!results[0].meta.changes) fail(410,invitationError)
    return send(200,{ok:true,email:invite.email})
  }
  const rawToken = (request.headers.get('Cookie') || '').split(';').map(s=>s.trim()).find(s=>s.startsWith('sg_session='))?.slice(11) || ''
  const token = await digest(rawToken)
  const user = await db.prepare(`SELECT u.id,u.email,u.name,u.role FROM sessions s JOIN users u ON u.id=s.user_id
    WHERE s.token=? AND s.expires>? AND u.disabled=0 AND u.deleted_at IS NULL AND u.auth_version=s.auth_version`).bind(token,Date.now()).first()
  if (!user) fail(401, 'Bitte anmelden.')
  if (path === '/api/me' && request.method === 'GET') return send(200,{user})
  if (path === '/api/logout' && request.method === 'POST') {
    await db.prepare('DELETE FROM sessions WHERE token=?').bind(token).run()
    return send(200,{}, { 'Set-Cookie':cookie(request,'',0) })
  }
  const outlookResponse=await outlookRoute(request,env,db,user,url,{json,rateLimit,digest})
  if(outlookResponse)return outlookResponse
  if (path === '/api/event-notices' && request.method === 'GET') {
    const [rows,total]=await db.batch([
      db.prepare(`SELECT n.*,e.id AS current_event_id,e.date AS current_date FROM event_notice_recipients r
        JOIN event_notices n ON n.id=r.notice_id
        LEFT JOIN events e ON e.id=(SELECT ev.id FROM events ev WHERE ev.id=n.event_id OR (n.series_id IS NOT NULL AND ev.series_id=n.series_id) ORDER BY ev.date,ev.time,ev.id LIMIT 1)
        WHERE r.user_id=? AND r.read_at IS NULL ORDER BY n.created_at DESC,n.id DESC LIMIT 50`).bind(user.id),
      db.prepare('SELECT COUNT(*) AS total FROM event_notice_recipients WHERE user_id=? AND read_at IS NULL').bind(user.id)
    ])
    return send(200,{notices:rows.results,total:total.results[0].total})
  }
  const noticeMatch=path.match(/^\/api\/event-notices\/([a-f0-9]{32})\/read$/)
  if (noticeMatch && request.method==='POST') {
    const result=await db.prepare('UPDATE event_notice_recipients SET read_at=COALESCE(read_at,?) WHERE notice_id=? AND user_id=?').bind(Date.now(),noticeMatch[1],user.id).run()
    if(!result.meta.changes)fail(404,'Hinweis nicht gefunden.')
    return send(200,{ok:true})
  }
  if (path === '/api/messages/summary' && request.method === 'GET') {
    const row=await db.prepare('SELECT COUNT(*) AS unread FROM messages WHERE recipient_id=? AND read_at IS NULL').bind(user.id).first()
    const pending=await db.prepare(`SELECT u.id,u.name,COUNT(*) AS count FROM messages m JOIN users u ON u.id=m.recipient_id
      WHERE m.sender_id=? AND m.read_at IS NULL AND u.deleted_at IS NULL GROUP BY u.id,u.name ORDER BY u.name COLLATE NOCASE`).bind(user.id).all()
    return send(200,{...row,pending:pending.results})
  }
  if (path === '/api/messages' && request.method === 'GET') {
    const recipients=await db.prepare('SELECT id,name FROM users WHERE disabled=0 AND deleted_at IS NULL AND id<>? ORDER BY name COLLATE NOCASE,id').bind(user.id).all()
    const threads=await db.prepare(`WITH mine AS (
      SELECT *,CASE WHEN sender_id=? THEN recipient_id ELSE sender_id END AS peer_id FROM messages WHERE sender_id=? OR recipient_id=?
    ) SELECT u.id,u.name,u.disabled,m.body,m.created_at,m.id AS last_id,
      (SELECT COUNT(*) FROM messages n WHERE n.sender_id=u.id AND n.recipient_id=? AND n.read_at IS NULL) AS unread
      FROM mine m JOIN users u ON u.id=m.peer_id
      WHERE m.id=(SELECT MAX(x.id) FROM mine x WHERE x.peer_id=m.peer_id)
      ORDER BY m.id DESC`).bind(user.id,user.id,user.id,user.id).all()
    return send(200,{recipients:recipients.results,threads:threads.results})
  }
  if (path === '/api/messages/broadcast' && request.method === 'POST') {
    const b=await json(request)
    if (!Array.isArray(b.recipients)||!b.recipients.length||b.recipients.length>50||b.recipients.some(id=>!Number.isSafeInteger(id)||id===user.id)||new Set(b.recipients).size!==b.recipients.length) fail(400,'Bitte 1 bis 50 verschiedene Empfänger auswählen.')
    if (typeof b.body!=='string'||!b.body.trim()||b.body.length>4000||typeof b.clientId!=='string'||!/^[a-f0-9-]{36}$/.test(b.clientId)) fail(400,'Bitte eine Nachricht mit höchstens 4000 Zeichen eingeben.')
    const ids=[...b.recipients].sort((a,b)=>a-b),body=b.body.trim()
    const signature=await digest(JSON.stringify({ids,body}))
    const keys=ids.map(id=>`${b.clientId}:${signature}:${id}`)
    // A single transaction inserts every private copy or none, including retry requests.
    await rateLimit(db,`message-broadcast:${user.id}`,20)
    const checks=ids.map(id=>db.prepare('SELECT id FROM users WHERE id=? AND disabled=0').bind(id))
    const active=await db.batch(checks)
    if (active.some(r=>!r.results.length)) fail(400,'Mindestens ein Empfänger ist nicht mehr freigeschaltet. Bitte Auswahl aktualisieren.')
    const result=await db.batch(ids.map((id,i)=>db.prepare(`INSERT INTO messages(sender_id,recipient_id,body,created_at,client_id) VALUES(?,?,?,?,?) ON CONFLICT(sender_id,client_id) DO NOTHING`).bind(user.id,id,body,Date.now(),keys[i])))
    return send(200,{ok:true,count:ids.length,inserted:result.reduce((n,r)=>n+r.meta.changes,0)})
  }
  const messageThread=path.match(/^\/api\/messages\/(\d+)(\/read)?$/)
  if (messageThread) {
    const peerId=Number(messageThread[1])
    if (!Number.isSafeInteger(peerId) || peerId===user.id) fail(400,'Bitte eine andere Person auswählen.')
    const peer=await db.prepare('SELECT id,name,(disabled OR deleted_at IS NOT NULL) AS disabled FROM users WHERE id=?').bind(peerId).first()
    if (!peer) fail(404,'Person nicht gefunden.')
    if (request.method==='GET' && !messageThread[2]) {
      const raw=url.searchParams.get('before'),before=raw===null ? Number.MAX_SAFE_INTEGER : Number(raw)
      if (!Number.isSafeInteger(before)||before<1) fail(400,'Ungültige Nachrichtenseite.')
      const result=await db.prepare(`SELECT id,sender_id,recipient_id,body,created_at,read_at FROM messages
        WHERE ((sender_id=? AND recipient_id=?) OR (sender_id=? AND recipient_id=?)) AND id<? ORDER BY id DESC LIMIT 101`).bind(user.id,peerId,peerId,user.id,before).all()
      const rows=result.results.slice(0,100).reverse()
      return send(200,{peer,messages:rows,hasMore:result.results.length>100})
    }
    if (request.method==='POST' && messageThread[2]) {
      const b=await json(request)
      if (!Number.isSafeInteger(b.through)||b.through<1) fail(400,'Ungültige Nachricht.')
      await db.prepare('UPDATE messages SET read_at=? WHERE recipient_id=? AND sender_id=? AND id<=? AND read_at IS NULL').bind(Date.now(),user.id,peerId,b.through).run()
      return send(200,{ok:true})
    }
    if (request.method==='POST' && !messageThread[2]) {
      if (peer.disabled) fail(400,'Dieser Zugang ist gesperrt. Du kannst hier keine neue Nachricht senden.')
      const b=await json(request)
      if (typeof b.body!=='string'||!b.body.trim()||b.body.length>4000||typeof b.clientId!=='string'||!/^[a-f0-9-]{36}$/.test(b.clientId)) fail(400,'Bitte eine Nachricht mit höchstens 4000 Zeichen eingeben.')
      const existing=await db.prepare('SELECT id,recipient_id,body FROM messages WHERE sender_id=? AND client_id=?').bind(user.id,b.clientId).first()
      if (existing) {
        if (existing.recipient_id!==peerId||existing.body!==b.body.trim()) fail(409,'Diese Sendeanfrage wurde bereits verwendet.')
        return send(200,{ok:true,id:existing.id})
      }
      await rateLimit(db,`messages:${user.id}`,100)
      const row=await db.prepare(`INSERT INTO messages(sender_id,recipient_id,body,created_at,client_id)
        VALUES(?,?,?,?,?) ON CONFLICT(sender_id,client_id) DO NOTHING RETURNING id`).bind(user.id,peerId,b.body.trim(),Date.now(),b.clientId).first()
      return send(201,{ok:true,id:row?.id})
    }
    fail(405,'Methode nicht erlaubt.')
  }
  if (path === '/api/contacts' && request.method === 'GET') {
    const result=await db.prepare(`SELECT c.* FROM contacts c JOIN users u ON u.id=c.user_id
      WHERE u.disabled=0 AND u.deleted_at IS NULL ORDER BY c.name COLLATE NOCASE,c.user_id`).all()
    return send(200,{contacts:result.results})
  }
  const contactMatch=path.match(/^\/api\/contacts\/(me|\d+)$/)
  if (contactMatch && ['PUT','DELETE'].includes(request.method)) {
    const ownerId=contactMatch[1]==='me' ? user.id : Number(contactMatch[1])
    if (ownerId!==user.id && user.role!=='admin') fail(403,'Du kannst nur deinen eigenen Kontakteintrag ändern.')
    const b=await json(request)
    if (!Number.isInteger(b.version) || b.version<0) fail(400,'Eintragsversion fehlt.')
    if (!await db.prepare('SELECT id FROM users WHERE id=? AND disabled=0').bind(ownerId).first()) fail(404,'Person nicht gefunden.')
    if (request.method==='DELETE') {
      const result=await db.prepare('DELETE FROM contacts WHERE user_id=? AND version=?').bind(ownerId,b.version).run()
      if (!result.meta.changes) {
        const found=await db.prepare('SELECT user_id FROM contacts WHERE user_id=?').bind(ownerId).first()
        fail(found ? 409 : 404,found ? 'Dieser Eintrag wurde inzwischen geändert. Bitte neu öffnen.' : 'Eintrag wurde bereits entfernt.')
      }
      return send(200,{ok:true})
    }
    if (ownerId!==user.id && b.version===0) fail(403,'Neue Einträge können nur von der jeweiligen Person selbst angelegt werden.')
    if (b.shared!==true) fail(400,'Bitte bestätigen, dass diese Angaben im internen Kontaktbuch sichtbar sein dürfen.')
    const fields=['name','team','position','phone','email'],limits=[100,100,100,50,254]
    if (!fields.every((key,i)=>typeof b[key]==='string'&&b[key].length<=limits[i]) || !b.name.trim()) fail(400,'Bitte einen Namen eintragen und die Feldlängen prüfen.')
    const values=fields.map(key=>b[key].trim())
    if (values[4] && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(values[4])) fail(400,'Bitte eine gültige E-Mail eintragen oder das Feld leer lassen.')
    if (values[3] && !/^[+0-9 ()/.-]+$/.test(values[3])) fail(400,'Bitte eine Telefonnummer mit Ziffern und üblichen Trennzeichen eintragen oder das Feld leer lassen.')
    const result=b.version===0
      ? await db.prepare(`INSERT INTO contacts(user_id,name,team,position,phone,email,updated_at) VALUES(?,?,?,?,?,?,?)
          ON CONFLICT(user_id) DO NOTHING`).bind(ownerId,...values,Date.now()).run()
      : await db.prepare('UPDATE contacts SET name=?,team=?,position=?,phone=?,email=?,updated_at=?,version=version+1 WHERE user_id=? AND version=?').bind(...values,Date.now(),ownerId,b.version).run()
    if (!result.meta.changes) fail(409,'Dieser Eintrag wurde inzwischen geändert oder entfernt. Bitte neu öffnen.')
    return send(b.version===0 ? 201 : 200,{ok:true})
  }
  if (path === '/api/users') {
    if (user.role !== 'admin') fail(403, 'Nur für die Vereinsverwaltung.')
    if (request.method === 'GET') return send(200, { manageAccounts:true, invitationSupport:true,
      users:(await db.prepare(`SELECT ${userColumns},password='' AS activation_pending,
        (SELECT expires FROM invitations i WHERE i.user_id=users.id AND i.auth_version=users.auth_version) AS invitation_expires
        FROM users WHERE deleted_at IS NULL ORDER BY name`).all()).results })
    if (request.method === 'POST') {
      const b = await json(request)
      if (!validUser(b)) fail(400, 'Name, gültige E-Mail und Passwort mit 12–128 Zeichen erforderlich.')
      const result = await db.prepare("INSERT INTO users(email,name,password,role) VALUES(?,?,?,'member') ON CONFLICT(email) DO NOTHING").bind(b.email.trim().toLowerCase(),b.name.trim(),await passwordHash(b.password, env.PASSWORD_PEPPER)).run()
      if (!result.meta.changes) fail(409, 'Diese E-Mail ist bereits registriert.')
      return send(201, {ok:true})
    }
  }
  if (path === '/api/invitations' && request.method === 'POST') {
    if (user.role !== 'admin') fail(403,'Nur für die Vereinsverwaltung.')
    const b = await json(request)
    if (!validIdentity(b)) fail(400,'Name und gültige E-Mail erforderlich.')
    const email = b.email.trim().toLowerCase()
    if (await db.prepare('SELECT id FROM users WHERE email=?').bind(email).first()) fail(409,'Diese Person ist bereits angelegt. Bitte bei ihrem Eintrag „Neuen Zugangslink erstellen“ wählen.')
    const token = randomToken(), expires = Date.now()+7*DAY
    try {
      await db.batch([
        db.prepare("INSERT INTO users(email,name,password,role,disabled) VALUES(?,?,'','member',1)").bind(email,b.name.trim()),
        db.prepare('INSERT INTO invitations(user_id,token_hash,auth_version,expires) SELECT id,?,auth_version,? FROM users WHERE email=?').bind(await digest(token),expires,email)
      ])
    } catch(e) {
      if (String(e.message).includes('UNIQUE constraint failed')) fail(409,'Diese E-Mail ist bereits registriert.')
      throw e
    }
    return send(201,invitationResult(request,token,expires))
  }
  const inviteMatch = path.match(/^\/api\/users\/(\d+)\/invitation$/)
  if (inviteMatch && ['POST','DELETE'].includes(request.method)) {
    if (user.role !== 'admin') fail(403,'Nur für die Vereinsverwaltung.')
    const target = await db.prepare('SELECT id,role,auth_version FROM users WHERE id=? AND deleted_at IS NULL').bind(Number(inviteMatch[1])).first()
    if (!target) fail(404,'Konto nicht gefunden.')
    if (request.method === 'DELETE') {
      await db.prepare('DELETE FROM invitations WHERE user_id=?').bind(target.id).run()
      return send(200,{ok:true})
    }
    const token = randomToken(), expires = Date.now()+7*DAY
    // Reissuing replaces the old link. Existing passwords/sessions stay valid
    // until the person actually sets a new password through the link.
    const result = await db.prepare(`INSERT INTO invitations(user_id,token_hash,auth_version,expires)
      SELECT id,?,auth_version,? FROM users WHERE id=? AND auth_version=? AND deleted_at IS NULL
      ON CONFLICT(user_id) DO UPDATE SET token_hash=excluded.token_hash,
      auth_version=excluded.auth_version,expires=excluded.expires`).bind(await digest(token),expires,target.id,target.auth_version).run()
    if (!result.meta.changes) fail(409,'Konto wurde inzwischen geändert. Bitte erneut versuchen.')
    return send(201,invitationResult(request,token,expires))
  }
  const accountMatch = path.match(/^\/api\/users\/(\d+)$/)
  if (accountMatch && request.method === 'DELETE') {
    if (user.role!=='admin') fail(403,'Nur für die Vereinsverwaltung.')
    const id=Number(accountMatch[1]),b=await json(request)
    const target=await db.prepare('SELECT id,role,email FROM users WHERE id=? AND deleted_at IS NULL').bind(id).first()
    if(!target)fail(404,'Teilnehmer nicht gefunden oder bereits gelöscht.')
    if(target.role==='admin'||id===user.id)fail(400,'Administratoren und der eigene Zugang können hier nicht gelöscht werden.')
    if(b.confirm!==true||b.email!==target.email)fail(400,'Bitte das Löschen dieses Teilnehmers bestätigen.')
    // Keep a disabled, anonymised identity for existing private conversations.
    // New accounts get a new id and cannot inherit any of those conversations.
    const result=await db.batch([
      db.prepare("UPDATE users SET email=?,name='Entfernter Teilnehmer',password='',disabled=1,auth_version=auth_version+1,deleted_at=? WHERE id=? AND deleted_at IS NULL AND email=? AND role='member'").bind(`removed-${id}-${randomToken(16)}@deleted.invalid`,Date.now(),id,target.email),
      db.prepare('DELETE FROM sessions WHERE user_id=?').bind(id),
      db.prepare('DELETE FROM invitations WHERE user_id=?').bind(id),
      db.prepare('DELETE FROM contacts WHERE user_id=?').bind(id),
      db.prepare('DELETE FROM event_notice_recipients WHERE user_id=?').bind(id),
      db.prepare('DELETE FROM rate_limits WHERE key=?').bind(`/api/login:${await digest(target.email.toLowerCase())}`)
    ])
    if(!result[0].meta.changes)fail(409,'Der Teilnehmer wurde inzwischen geändert. Bitte neu laden.')
    return send(200,{ok:true})
  }
  if (accountMatch && request.method === 'PATCH') {
    if (user.role !== 'admin') fail(403, 'Nur für die Vereinsverwaltung.')
    const id = Number(accountMatch[1]), b = await json(request)
    const target = await db.prepare('SELECT id,role FROM users WHERE id=? AND deleted_at IS NULL').bind(id).first()
    if (!target) fail(404, 'Konto nicht gefunden.')
    // Members are created through this UI. Administrators cannot be disabled here.
    if (b.action === 'disable') {
      if (target.role === 'admin') fail(400, 'Verwaltungskonten können hier nicht gesperrt werden.')
      await db.batch([db.prepare('UPDATE users SET disabled=1,auth_version=auth_version+1 WHERE id=?').bind(id),db.prepare('DELETE FROM invitations WHERE user_id=?').bind(id)])
    } else if (b.action === 'reset-password') {
      if (!validPassword(b.password)) fail(400, 'Passwort muss 12–128 Zeichen haben.')
      await db.batch([db.prepare('UPDATE users SET password=?,disabled=0,auth_version=auth_version+1 WHERE id=? AND deleted_at IS NULL').bind(await passwordHash(b.password,env.PASSWORD_PEPPER),id),db.prepare('DELETE FROM invitations WHERE user_id=?').bind(id)])
    } else fail(400, 'Unbekannte Aktion.')
    await db.prepare('DELETE FROM sessions WHERE user_id=?').bind(id).run()
    return send(200,{ok:true})
  }
  if (path === '/api/event-types' && request.method === 'GET') {
    return send(200,{eventTypes:(await db.prepare('SELECT * FROM event_types ORDER BY rowid').all()).results})
  }
  if (path === '/api/event-types' && request.method === 'POST') {
    if (user.role !== 'admin') fail(403,'Nur für die Vereinsverwaltung.')
    const values = typeData(await json(request)), id = `custom_${randomToken(12)}`
    const result = await db.prepare('INSERT INTO event_types(id,name,name_key,color) VALUES(?,?,?,?) ON CONFLICT(name_key) DO NOTHING').bind(id,...values).run()
    if (!result.meta.changes) fail(409,'Eine Terminart mit diesem Namen gibt es bereits.')
    return send(201,{id})
  }
  const typeMatch = path.match(/^\/api\/event-types\/([a-z0-9_]+)$/)
  if (typeMatch && request.method === 'PUT') {
    if (user.role !== 'admin') fail(403,'Nur für die Vereinsverwaltung.')
    const b = await json(request), values = typeData(b)
    if (!Number.isInteger(b.version) || typeof b.enabled !== 'boolean') fail(400,'Terminartversion oder Status fehlt.')
    let result
    try {
      result = await db.prepare(`UPDATE event_types SET name=?,name_key=?,color=?,enabled=?,version=version+1
        WHERE id=? AND version=? AND (?=1 OR enabled=0 OR (SELECT count(*) FROM event_types WHERE enabled=1)>1)`)
        .bind(...values,b.enabled ? 1 : 0,typeMatch[1],b.version,b.enabled ? 1 : 0).run()
    } catch(e) {
      if (String(e.message).includes('UNIQUE constraint failed')) fail(409,'Eine Terminart mit diesem Namen gibt es bereits.')
      throw e
    }
    if (!result.meta.changes) {
      const old = await db.prepare('SELECT version FROM event_types WHERE id=?').bind(typeMatch[1]).first()
      if (!old) fail(404,'Terminart nicht gefunden.')
      if (old.version !== b.version) fail(409,'Diese Terminart wurde inzwischen geändert. Bitte neu öffnen.')
      fail(400,'Mindestens eine Terminart muss verfügbar bleiben.')
    }
    return send(200,{ok:true})
  }
  if (path === '/api/series' && request.method === 'POST') {
    const b = await json(request), values = await eventData(b,db)
    let dates
    try { dates = weeklyDates(b.date,b.repeatUntil,b.weekdays) } catch(e) { fail(400,e.message) }
    const seriesId = randomToken(16), occurrences=dates.map(date=>({id:randomToken(16),date}))
    const results=await db.batch([
      db.prepare(`INSERT INTO event_series(id,start_date,end_date,weekdays)
        SELECT ?,?,?,? FROM event_types WHERE id=? AND enabled=1`)
        .bind(seriesId,b.date,b.repeatUntil,JSON.stringify([...b.weekdays].sort((a,b)=>a-b)),b.type),
      db.prepare(`INSERT INTO events(id,title,date,time,endTime,place,type,createdBy,series_id)
        SELECT json_extract(j.value,'$.id'),?,json_extract(j.value,'$.date'),?,?,?,?,?,?
        FROM json_each(?) j WHERE EXISTS(SELECT 1 FROM event_series WHERE id=?)`)
        .bind(values[0],values[2],values[3],values[4],values[5],user.name,seriesId,JSON.stringify(occurrences),seriesId),
      ...eventNoticeStatements(db,occurrences[0].id,user,seriesId,occurrences.length,dates.at(-1))
    ])
    if (!results[0].meta.changes) fail(409,'Die Terminart wurde ausgeblendet. Bitte neu laden.')
    return send(201,{seriesId,count:occurrences.length})
  }
  const seriesMatch=path.match(/^\/api\/series\/([a-f0-9]{32})$/)
  if (seriesMatch && ['PUT','DELETE'].includes(request.method)) {
    const b=await json(request)
    if (!Number.isInteger(b.version) || b.version<1) fail(400,'Serienversion fehlt.')
    const series=await db.prepare('SELECT id,version FROM event_series WHERE id=?').bind(seriesMatch[1]).first()
    if (!series) fail(404,'Serie nicht gefunden.')
    let values=null
    if (request.method==='PUT') {
      const different=await db.prepare('SELECT id FROM events WHERE series_id=? AND type!=? LIMIT 1').bind(series.id,b.type || '').first()
      values=await eventData({...b,date:'2000-01-01'},db,different ? null : b.type)
    }
    const nonce=randomToken(16)
    const statements=[db.prepare('UPDATE event_series SET version=version+1,last_mutation=? WHERE id=? AND version=?').bind(nonce,series.id,b.version)]
    if (request.method==='PUT') {
      statements.push(db.prepare(`UPDATE events SET title=?,time=?,endTime=?,place=?,type=?,version=version+1
        WHERE series_id=? AND EXISTS(SELECT 1 FROM event_series WHERE id=? AND last_mutation=?)`)
        .bind(values[0],values[2],values[3],values[4],values[5],series.id,series.id,nonce))
    } else {
      statements.push(db.prepare('DELETE FROM events WHERE series_id=? AND EXISTS(SELECT 1 FROM event_series WHERE id=? AND last_mutation=?)').bind(series.id,series.id,nonce))
      statements.push(db.prepare('DELETE FROM event_series WHERE id=? AND last_mutation=?').bind(series.id,nonce))
    }
    const results=await db.batch(statements)
    if (!results[0].meta.changes) fail(409,'Die Serie wurde inzwischen geändert. Bitte neu öffnen.')
    return send(200,{ok:true,count:results[1].meta.changes})
  }
  if (path === '/api/events' && request.method === 'GET') {
    const month = url.searchParams.get('month')
    if (month && !/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) fail(400, 'Ungültiger Monat.')
    const select=`SELECT e.*,s.version AS seriesVersion,s.start_date AS seriesStart,s.end_date AS seriesEnd,s.weekdays AS seriesWeekdays
      FROM events e LEFT JOIN event_series s ON e.series_id=s.id`
    const query = month
      ? db.prepare(`${select} WHERE e.date>=? AND e.date<=? ORDER BY e.date,e.time,e.id`).bind(`${month}-01`,`${month}-31`)
      : db.prepare(`${select} ORDER BY e.date,e.time,e.id`)
    const [events, types] = await db.batch([query,db.prepare('SELECT * FROM event_types ORDER BY rowid')])
    return send(200,{events:events.results,eventTypes:types.results,recurringSupport:true})
  }
  if (path === '/api/events' && request.method === 'POST') {
    const values = await eventData(await json(request),db), id = randomToken(16)
    const results = await db.batch([db.prepare(`INSERT INTO events(id,title,date,time,endTime,place,type,createdBy)
      SELECT ?,?,?,?,?,?,?,? FROM event_types WHERE id=? AND enabled=1`).bind(id,...values,user.name,values[5]),
      ...eventNoticeStatements(db,id,user)])
    if (!results[0].meta.changes) fail(409,'Die Terminart wurde ausgeblendet. Bitte eine andere wählen.')
    return send(201,{id})
  }
  const match = path.match(/^\/api\/events\/([a-f0-9]{32})$/)
  if (match && ['PUT','DELETE'].includes(request.method)) {
    const b = await json(request)
    if (!Number.isInteger(b.version) || b.version < 1) fail(400, 'Terminversion fehlt.')
    const oldEvent = request.method === 'PUT' ? await db.prepare('SELECT type FROM events WHERE id=?').bind(match[1]).first() : null
    const values = request.method === 'PUT' ? await eventData(b,db,oldEvent?.type) : null
    const statements=[]
    if (request.method==='DELETE') {
      statements.push(db.prepare('UPDATE event_series SET version=version+1 WHERE id=(SELECT series_id FROM events WHERE id=? AND version=?)').bind(match[1],b.version))
      statements.push(db.prepare('DELETE FROM events WHERE id=? AND version=?').bind(match[1],b.version))
    } else {
      statements.push(db.prepare(`UPDATE event_series SET version=version+1 WHERE id=(SELECT series_id FROM events
        WHERE id=? AND version=? AND (type=? OR EXISTS(SELECT 1 FROM event_types WHERE id=? AND enabled=1)))`).bind(match[1],b.version,b.type,b.type))
      statements.push(db.prepare('UPDATE events SET title=?,date=?,time=?,endTime=?,place=?,type=?,version=version+1 WHERE id=? AND version=? AND (type=? OR EXISTS(SELECT 1 FROM event_types WHERE id=? AND enabled=1))').bind(...values,match[1],b.version,b.type,b.type))
    }
    const results=await db.batch(statements),result=results[1]
    if (!result.meta.changes) {
      const existing = await db.prepare('SELECT id FROM events WHERE id=?').bind(match[1]).first()
      fail(existing ? 409 : 404, existing ? 'Der Termin wurde inzwischen geändert. Bitte neu öffnen.' : 'Termin wurde bereits gelöscht.')
    }
    return send(200,{ok:true})
  }
  fail(404, 'Nicht gefunden.')
}
export default {
  async fetch(request, env) {
    try { return await handle(request, env) }
    catch(e) {
      if (!e.status) console.error('Kalenderanfrage fehlgeschlagen:', e.message)
      return send(e.status || 503, {error:e.status ? e.message : 'Der Kalender ist vorübergehend nicht verfügbar. Bitte später erneut versuchen.'})
    }
  }
}
