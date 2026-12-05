import 'dotenv/config'
import express from 'express'
import cors from 'cors'
import rateLimit from 'express-rate-limit'
import crypto from 'crypto'
import pino from 'pino'
import { createClient } from '@supabase/supabase-js'
import makeWASocket, {
  DisconnectReason, fetchLatestBaileysVersion, makeCacheableSignalKeyStore, jidNormalizedUser
} from '@whiskeysockets/baileys'
import { useSupabaseAuthState } from './authState.js'

const sb = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SECRET_KEY, { auth: { persistSession: false } })
const sessions = new Map() // sid -> { sock, status, names: Map(jid -> pushName) }
const sha = t => crypto.createHash('sha256').update(t).digest('hex')
const idsOf = p => [p.id, p.lid, p.phoneNumber, p.jid].filter(Boolean).map(jidNormalizedUser)
const meIds = sock => [sock.user?.id, sock.user?.lid].filter(Boolean).map(jidNormalizedUser)
const isAdminOf = (participants, ids) =>
  participants.some(p => p.admin && idsOf(p).some(i => ids.includes(i)))

// ---------- sesiuni WhatsApp ----------
async function wipe(sid) {
  sessions.delete(sid)
  await sb.from('wa_auth').delete().eq('session_id', sid)
  await sb.from('wa_sessions').update({ status: 'logged_out' }).eq('id', sid)
}

async function startSession(sid, wantCodeFor) {
  const { state, saveCreds } = await useSupabaseAuthState(sb, sid)
  const { version } = await fetchLatestBaileysVersion()
  const logger = pino({ level: 'silent' })
  const sock = makeWASocket({
    version, logger, printQRInTerminal: false, markOnlineOnConnect: false,
    browser: ['Ubuntu', 'Chrome', '22.04.4'],
    auth: { creds: state.creds, keys: makeCacheableSignalKeyStore(state.keys, logger) }
  })
  const s = { sock, status: 'connecting', names: new Map() }
  sessions.set(sid, s)

  sock.ev.on('creds.update', saveCreds)
  sock.ev.on('connection.update', async u => {
    if (u.connection === 'open') {
      s.status = 'open'
      await sb.from('wa_sessions').update({ status: 'open' }).eq('id', sid)
    }
    if (u.connection === 'close') {
      const code = u.lastDisconnect?.error?.output?.statusCode
      const registered = sock.authState.creds.registered
      if (code === DisconnectReason.loggedOut || (!registered && code !== DisconnectReason.restartRequired)) return wipe(sid)
      s.status = 'connecting'
      setTimeout(() => startSession(sid).catch(console.error), 3000)
    }
  })
  sock.ev.on('messages.upsert', ({ messages }) =>
    messages.forEach(m => onMessage(sid, s, m).catch(e => console.error('cmd error', e))))

  if (wantCodeFor && !state.creds.registered) {
    await new Promise(r => setTimeout(r, 2500))
    return sock.requestPairingCode(wantCodeFor)
  }
}

// ---------- comenzi: /ban <nume|numar|@mentiune|reply> [minute] ----------
async function onMessage(sid, s, m) {
  const gid = m.key.remoteJid
  if (!gid?.endsWith('@g.us') || !m.message) return
  const sender = jidNormalizedUser(m.key.participant || m.participant || '')
  if (m.pushName && sender) s.names.set(sender, m.pushName)
  const text = m.message.conversation || m.message.extendedTextMessage?.text || ''
  if (!/^\/ban(\s|$)/i.test(text)) return

  const sock = s.sock
  const meta = await sock.groupMetadata(gid)
  const mine = meIds(sock)
  const allowed = m.key.fromMe || isAdminOf(meta.participants.filter(p => idsOf(p).includes(sender)), [sender])
  if (!allowed) return
  if (!isAdminOf(meta.participants, mine)) {
    return void sock.sendMessage(gid, { text: 'Nu pot da ban: contul conectat nu este admin in acest grup.' })
  }

  const args = text.trim().split(/\s+/).slice(1)
  let minutes = 10
  if (args.length && /^\d{1,4}$/.test(args[args.length - 1])) minutes = parseInt(args.pop(), 10)
  if (minutes < 1) minutes = 1
  const ctx = m.message.extendedTextMessage?.contextInfo
  const query = args.filter(a => !a.startsWith('@')).join(' ').toLowerCase()
  const digits = args.join('').replace(/\D/g, '')

  let target
  const wanted = [...(ctx?.mentionedJid || []), ctx?.participant].filter(Boolean).map(jidNormalizedUser)
  if (wanted.length) target = meta.participants.find(p => idsOf(p).some(i => wanted.includes(i)))
  else if (digits.length >= 7) target = meta.participants.find(p => idsOf(p).some(i => i.split('@')[0].includes(digits)))
  else if (query) {
    target = meta.participants.find(p => idsOf(p).some(i => (s.names.get(i) || '').toLowerCase().includes(query)))
  }
  if (!target) {
    return void sock.sendMessage(gid, { text: 'Nu am gasit persoana. Foloseste: /ban @persoana 10, raspunde la un mesaj cu /ban 10, sau /ban numar 10. Dupa nume merge doar daca persoana a scris in grup de cand ruleaza botul.' })
  }
  if (target.admin) return void sock.sendMessage(gid, { text: 'Nu pot da ban unui admin.' })
  if (idsOf(target).some(i => mine.includes(i))) return

  const jid = target.id
  const name = idsOf(target).map(i => s.names.get(i)).find(Boolean) || jid.split('@')[0]
  await sock.sendMessage(gid, { text: `🚫 @${jid.split('@')[0]} a primit ban ${minutes} min.`, mentions: [jid] })
  await sock.groupParticipantsUpdate(gid, [jid], 'remove')
  await sb.from('bans').insert({
    session_id: sid, group_id: gid, group_name: meta.subject, user_jid: jid, user_name: name,
    minutes, unban_at: new Date(Date.now() + minutes * 60000).toISOString()
  })
  try {
    const link = `https://chat.whatsapp.com/${await sock.groupInviteCode(gid)}`
    await sock.sendMessage(target.phoneNumber || jid, { text: `Ai primit ban ${minutes} min din "${meta.subject}". Te poti intoarce dupa expirare: ${link}` })
  } catch {}
}

// ---------- re-adaugare dupa expirare ----------
setInterval(async () => {
  const { data } = await sb.from('bans').select('*').eq('status', 'active').lte('unban_at', new Date().toISOString())
  for (const b of data || []) {
    const s = sessions.get(b.session_id)
    if (!s || s.status !== 'open') continue
    let ok = false
    try {
      const r = await s.sock.groupParticipantsUpdate(b.group_id, [b.user_jid], 'add')
      ok = r?.[0]?.status === '200'
      if (!ok) {
        const link = `https://chat.whatsapp.com/${await s.sock.groupInviteCode(b.group_id)}`
        await s.sock.sendMessage(b.user_jid, { text: `Ban-ul a expirat. Reintra in grup: ${link}` })
      }
    } catch (e) { console.error('unban', e.message) }
    await sb.from('bans').update({ status: ok ? 'done' : 'failed' }).eq('id', b.id)
  }
}, 30000)

// ---------- API ----------
const app = express()
app.set('trust proxy', 1)
app.use(cors({ origin: process.env.FRONTEND_ORIGIN }))
app.use(express.json())

async function auth(req, res, next) {
  const t = (req.headers.authorization || '').replace('Bearer ', '')
  if (!t) return res.status(401).json({ error: 'Lipseste token-ul.' })
  const { data } = await sb.from('wa_sessions').select('id,status').eq('token_hash', sha(t)).maybeSingle()
  if (!data) return res.status(401).json({ error: 'Token invalid. Conecteaza-te din nou.' })
  req.sid = data.id
  next()
}

app.post('/api/login', rateLimit({ windowMs: 3600000, limit: 8 }), async (req, res) => {
  try {
    const phone = String(req.body.phone || '').replace(/\D/g, '')
    if (phone.length < 8 || phone.length > 15) return res.status(400).json({ error: 'Numar invalid. Scrie-l cu prefix de tara, fara +.' })
    const { data: ex } = await sb.from('wa_sessions').select('status').eq('id', phone).maybeSingle()
    if (ex?.status === 'open') return res.status(409).json({ error: 'Acest numar este deja conectat. Foloseste dispozitivul de pe care te-ai conectat.' })
    sessions.get(phone)?.sock.end?.()
    await sb.from('wa_auth').delete().eq('session_id', phone)
    const token = crypto.randomBytes(32).toString('hex')
    await sb.from('wa_sessions').upsert({ id: phone, token_hash: sha(token), status: 'pairing' })
    const code = await startSession(phone, phone)
    res.json({ code, token })
  } catch (e) { console.error(e); res.status(500).json({ error: 'Nu am putut genera codul. Incearca din nou.' }) }
})

app.get('/api/status', auth, (req, res) => res.json({ status: sessions.get(req.sid)?.status || 'closed' }))

app.get('/api/groups', auth, async (req, res) => {
  const s = sessions.get(req.sid)
  if (s?.status !== 'open') return res.status(409).json({ error: 'Contul nu este conectat inca.' })
  const all = await s.sock.groupFetchAllParticipating()
  const mine = meIds(s.sock)
  res.json(Object.values(all).filter(g => isAdminOf(g.participants, mine))
    .map(g => ({ id: g.id, name: g.subject, members: g.participants.length })))
})

app.get('/api/bans', auth, async (req, res) => {
  const { data } = await sb.from('bans').select('group_name,user_name,minutes,unban_at,status')
    .eq('session_id', req.sid).order('created_at', { ascending: false }).limit(50)
  res.json(data || [])
})

app.post('/api/logout', auth, async (req, res) => {
  try { await sessions.get(req.sid)?.sock.logout() } catch {}
  await wipe(req.sid)
  res.json({ ok: true })
})

app.get('/', (_, res) => res.send('ok'))

// ---------- pornire: reia sesiunile salvate ----------
app.listen(process.env.PORT || 8080, async () => {
  const { data } = await sb.from('wa_sessions').select('id').eq('status', 'open')
  for (const r of data || []) startSession(r.id).catch(console.error)
  console.log('Backend pornit')
})
