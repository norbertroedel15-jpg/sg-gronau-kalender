import { useCallback, useEffect, useRef, useState } from 'react'
import { api } from './api.js'
import OutlookSetup from './OutlookSetup.jsx'

export default function Members({ onClose }) {
  const dialog = useRef(null), linkInput = useRef(null)
  const [manageAccounts, setManageAccounts] = useState(false)
  const [invitationSupport, setInvitationSupport] = useState(null)
  const [selected, setSelected] = useState(null)
  const [members, setMembers] = useState([])
  const [error, setError] = useState('')
  const [message, setMessage] = useState('')
  const [busy, setBusy] = useState(false)
  const [link, setLink] = useState(null)
  const [copied, setCopied] = useState(false)
  const [mailStatus,setMailStatus] = useState(null)
  const confirmation=useRef(null)
  const load = useCallback(async () => {
    try {
      const r = await api('users'); setMembers(r.users)
      setManageAccounts(Boolean(r.manageAccounts)); setInvitationSupport(Boolean(r.invitationSupport))
    } catch(e) { setError(e.message) }
  }, [])
  useEffect(() => {
    dialog.current.showModal()
    let active = true
    api('users').then(r => {
      if (!active) return
      setMembers(r.users); setManageAccounts(Boolean(r.manageAccounts)); setInvitationSupport(Boolean(r.invitationSupport))
    }).catch(e => { if (active) setError(e.message) })
    return () => { active = false }
  }, [])
  useEffect(()=>{if(selected)confirmation.current?.scrollIntoView({block:'nearest'})},[selected])
  function clearNotice() { setError(''); setMessage(''); setCopied(false) }
  async function save(e) {
    e.preventDefault(); const form = e.currentTarget, body = Object.fromEntries(new FormData(form))
    const sendMail=e.nativeEvent.submitter?.value==='email'
    setBusy(true); clearNotice();setLink(null)
    try {
      const existing=invitationSupport ? members.find(m=>m.email.toLowerCase()===body.email.trim().toLowerCase()) : null
      const r = await api(invitationSupport ? existing ? `users/${existing.id}/invitation` : 'invitations' : 'users', 'POST', existing ? {} : body)
      form.reset()
      if (invitationSupport) {
        setLink({...r, name:existing?.name||body.name}); setMessage(existing ? 'Diese Person ist bereits angelegt. Ein neuer Zugangslink wurde für ihr bestehendes Konto erstellt; alle vorherigen Links für dieses Konto sind ungültig. Nach dem Festlegen eines Kennworts ist der Zugang wieder aktiv.' : 'Einladung erstellt. Der Link bleibt hier zum Kopieren verfügbar.')
        if(sendMail){const sent=await api('invitation-mail','POST',{url:r.url});setMessage(`Microsoft hat die Einladung an ${sent.recipient} zum Versand angenommen. Bitte bei Bedarf auch den Spamordner prüfen.`)}
      } else setMessage('Zugang angelegt. Bitte die Zugangsdaten persönlich weitergeben.')
      await load()
    } catch(e) { setError(e.message);await load() } finally { setBusy(false) }
  }
  async function issue(member) {
    setBusy(true); clearNotice(); setSelected(null); setLink(null)
    try {
      const r = await api(`users/${member.id}/invitation`, 'POST', {})
      setLink({...r,name:member.name}); setMessage(member.disabled ? 'Neuer Zugangslink erstellt. Nach dem Öffnen und Festlegen eines eigenen Kennworts ist der Zugang wieder aktiv. Bitte diesen neuesten Link an die Person weitergeben.' : 'Neuer Zugangslink erstellt. Der vorherige Link für diese Person ist ungültig. Bitte diesen neuesten Link weitergeben; das bisherige Kennwort bleibt bis zum Festlegen eines neuen Kennworts gültig.')
      await load()
    } catch(e) { setError(e.message) } finally { setBusy(false) }
  }
  async function change(e) {
    e.preventDefault(); setBusy(true); clearNotice()
    try {
      if (selected.action === 'delete') {
        await api(`users/${selected.id}`, 'DELETE', {confirm:true,email:selected.email})
        setMessage('Teilnehmer und Kontakteintrag gelöscht. Du kannst die Person jetzt oben mit derselben E-Mail neu einladen. Gemeinsame Termine bleiben erhalten.')
      } else if (selected.action === 'revoke') {
        await api(`users/${selected.id}/invitation`, 'DELETE', {})
        setMessage('Einladungslink widerrufen. Ein bereits aktiver Zugang bleibt bestehen.')
      } else {
        await api(`users/${selected.id}`, 'PATCH', { action:selected.action, ...Object.fromEntries(new FormData(e.currentTarget)) })
        setMessage(selected.action === 'disable' ? 'Zugang gesperrt. Sitzungen und Einladungslinks sind ungültig.' : 'Passwort geändert. Bisherige Sitzungen wurden beendet.')
      }
      setSelected(null); setLink(null); await load()
    } catch(e) { setError(e.message) } finally { setBusy(false) }
  }
  async function emailLink(){setBusy(true);clearNotice();try{const r=await api('invitation-mail','POST',{url:link.url});setMessage(`Microsoft hat die Einladung an ${r.recipient} zum Versand angenommen. Dies bestätigt noch nicht die Zustellung.`)}catch(e){setError(e.message)}finally{setBusy(false)}}
  async function copyLink() {
    try { await navigator.clipboard.writeText(link.url); setCopied(true) }
    catch { linkInput.current.focus(); linkInput.current.select(); setMessage('Der Link ist markiert. Bitte mit Strg+C kopieren.') }
  }
  return <dialog ref={dialog} onCancel={onClose} aria-labelledby="members-title"><div className="edit-form">
    <h2 id="members-title">Vereinszugänge</h2>
    <p>{invitationSupport ? 'Du lädst Personen ein. Jede Person legt ihr eigenes Passwort fest. Alle angemeldeten Mitglieder können Termine anlegen, bearbeiten und löschen.' : 'Alle angemeldeten Mitglieder können Termine anlegen, bearbeiten und löschen.'}</p>
    <OutlookSetup onStatusChange={setMailStatus} />
    {link && <section className="invite-result" aria-labelledby="invite-link-title">
      <h3 id="invite-link-title">Einladungslink für {link.name}</h3>
      <p>Gültig bis {new Date(link.expires).toLocaleString('de-DE')}, einmal verwendbar. Nur an die vorgesehene Person weitergeben.</p>
      <label>Einladungslink<input ref={linkInput} value={link.url} readOnly onFocus={e=>e.target.select()} /></label>
      <button type="button" className="btn-primary" onClick={copyLink}>{copied ? 'Link kopiert' : 'Link kopieren'}</button>
      {mailStatus?.connected&&<button type="button" className="secondary" disabled={busy} onClick={emailLink}>Einladung per E-Mail senden</button>}
      <p>Der Link wird aus Sicherheitsgründen nur jetzt angezeigt. Falls du ihn verlierst, kannst du einen neuen erstellen.</p>
    </section>}
    {error && <p className="login-error" role="alert">{error}</p>}
    {message && <p role="status">{message}</p>}
    {invitationSupport === null && <p role="status">Zugänge werden geladen …</p>}
    {invitationSupport !== null && <form className="edit-form" onSubmit={save}>
      <h3>{invitationSupport ? 'Person einladen' : 'Person hinzufügen'}</h3>
      <label>Name<input name="name" required maxLength={100} /></label>
      <label>E-Mail<input name="email" type="email" required maxLength={254} autoComplete="off" /></label>
      {!invitationSupport && <label>Passwort (mindestens 12 Zeichen)<input name="password" type="password" required minLength={12} maxLength={128} autoComplete="new-password" /></label>}
      {invitationSupport&&mailStatus?.connected&&<button className="btn-primary" value="email" disabled={busy}>Einladung per E-Mail senden</button>}
      <button className="secondary" value="link" disabled={busy}>{busy ? 'Bitte warten …' : invitationSupport ? 'Einladungslink erstellen' : 'Zugang anlegen'}</button>
    </form>}
    <h3>Angelegte Personen</h3>
    <p>Kein Zugriff mehr? Bei der bestehenden Person „Neuen Zugangslink erstellen“ wählen. Nach der Annahme und einem neuen Kennwort ist auch ein gesperrter Zugang wieder aktiv. Löschen ist dafür nicht erforderlich. Ein Link wird per E-Mail nur verschickt, wenn Outlook verbunden ist; sonst „Link kopieren“ verwenden.</p>
    <ul className="member-list">{members.map(m => <li key={m.id}>
      <strong>{m.name}</strong> · {m.email}{m.role === 'admin' ? ' (Verwaltung)' : ''}
      <p>{m.activation_pending ? 'Wartet auf Aktivierung' : m.disabled ? 'Gesperrt – neuer Zugangslink möglich' : 'Aktiv'}{m.invitation_expires ? ` · Link gültig bis ${new Date(m.invitation_expires).toLocaleString('de-DE')}` : ''}</p>
      {manageAccounts && <div className="actions">
        {m.role!=='admin'&&<button type="button" className="secondary danger" disabled={busy} onClick={()=>{setSelected({...m,action:'delete'});setLink(null);clearNotice()}}>Teilnehmer löschen</button>}
        {invitationSupport ? <button className="secondary" disabled={busy} onClick={()=>issue(m)}>Neuen Zugangslink erstellen</button>
          : <button className="secondary" disabled={busy} onClick={()=>{setSelected({...m,action:'reset-password'});clearNotice()}}>Passwort ändern</button>}
        {invitationSupport && m.invitation_expires && <button className="secondary" disabled={busy} onClick={()=>{setSelected({...m,action:'revoke'});clearNotice()}}>Link widerrufen</button>}
        {m.role !== 'admin' && (!m.disabled || m.activation_pending) && <button className="secondary danger" disabled={busy} onClick={()=>{setSelected({...m,action:'disable'});clearNotice()}}>Zugang sperren</button>}
      </div>}
    </li>)}</ul>
    {selected && <form ref={confirmation} className="edit-form member-confirmation" onSubmit={change}>
      <h3>{selected.action === 'delete' ? 'Teilnehmer löschen' : selected.action === 'disable' ? 'Zugang sperren' : selected.action === 'revoke' ? 'Link widerrufen' : 'Passwort ändern'}: {selected.name}</h3>
      {selected.action === 'delete' ? <><p><strong>{selected.name} · {selected.email}</strong></p><p>Der Zugang und der Kontakteintrag werden gelöscht. Alle Sitzungen und bisherigen Zugangslinks werden sofort ungültig. Die E-Mail-Adresse kann danach für eine neue Einladung verwendet werden.</p><p>Gemeinsame Termine bleiben erhalten. Bestehende Nachrichten bleiben beim jeweiligen Gesprächspartner unter „Entfernter Teilnehmer“ lesbar. Ein neu angelegter Zugang erhält keinen Zugriff auf diese alten Gespräche.</p><label className="check-label"><input type="checkbox" required /> Ich möchte diesen Teilnehmer endgültig aus der Zugangsverwaltung entfernen.</label></> : selected.action === 'disable' ? <p>Der Zugang wird sofort gesperrt. Alle Sitzungen und Einladungslinks werden ungültig.</p>
        : selected.action === 'revoke' ? <p>Der Einladungslink wird ungültig. Ein bestehendes Passwort bleibt gültig.</p>
          : <label>Neues Passwort (mindestens 12 Zeichen)<input type="password" name="password" required minLength={12} maxLength={128} autoComplete="new-password" /></label>}
      <div className="actions"><button type="button" className="secondary" disabled={busy} onClick={()=>setSelected(null)}>Abbrechen</button><button className={selected.action==='delete'?'secondary danger':'btn-primary'} disabled={busy}>{selected.action==='delete'?'Teilnehmer endgültig löschen':'Bestätigen'}</button></div>
    </form>}
    <button type="button" className="secondary" onClick={onClose} disabled={busy}>Schließen</button>
  </div></dialog>
}
