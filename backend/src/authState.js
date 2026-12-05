import { initAuthCreds, BufferJSON, proto } from '@whiskeysockets/baileys'

// Salveaza credentialele Baileys in Supabase (tabela wa_auth) in loc de fisiere.
export async function useSupabaseAuthState(sb, sid) {
  const ser = v => JSON.parse(JSON.stringify(v, BufferJSON.replacer))
  const de = v => JSON.parse(JSON.stringify(v), BufferJSON.reviver)
  const get = async key => {
    const { data } = await sb.from('wa_auth').select('value').eq('session_id', sid).eq('key', key).maybeSingle()
    return data ? de(data.value) : null
  }
  const creds = (await get('creds')) || initAuthCreds()
  return {
    state: {
      creds,
      keys: {
        get: async (type, ids) => {
          const out = {}
          await Promise.all(ids.map(async id => {
            let v = await get(`${type}-${id}`)
            if (type === 'app-state-sync-key' && v) v = proto.Message.AppStateSyncKeyData.fromObject(v)
            out[id] = v
          }))
          return out
        },
        set: async data => {
          const up = [], rm = []
          for (const t in data) for (const id in data[t]) {
            const v = data[t][id], key = `${t}-${id}`
            v ? up.push({ session_id: sid, key, value: ser(v) }) : rm.push(key)
          }
          if (up.length) await sb.from('wa_auth').upsert(up)
          if (rm.length) await sb.from('wa_auth').delete().eq('session_id', sid).in('key', rm)
        }
      }
    },
    saveCreds: () => sb.from('wa_auth').upsert({ session_id: sid, key: 'creds', value: ser(creds) })
  }
}
