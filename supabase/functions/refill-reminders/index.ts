import { serve } from 'https://deno.land/std@0.168.0/http/server.ts'
import { supabaseAdmin } from '../_shared/supabase.ts'
import { sendPushNotifications } from '../_shared/pushNotification.ts'

function timingSafeBearerMatch(authHeader: string | null, expectedSecret: string): boolean {
  if (!authHeader || !expectedSecret) return false
  const expected = `Bearer ${expectedSecret}`
  const enc = new TextEncoder()
  const a = enc.encode(authHeader)
  const b = enc.encode(expected)
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i]
  return diff === 0
}

function formatIstDate(date = new Date()): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date)
  const val = (t: string) => parts.find((p) => p.type === t)?.value || ''
  return `${val('year')}-${val('month')}-${val('day')}`
}

function normalizeIndianPhone(rawPhone: string): string | null {
  const digits = String(rawPhone || '').replace(/\D/g, '')
  if (digits.length === 10) return digits
  if (digits.length === 12 && digits.startsWith('91')) return digits.slice(2)
  if (digits.length === 11 && digits.startsWith('0')) return digits.slice(1)
  return null
}

serve(async (req: Request) => {
  const cronSecret = Deno.env.get('CRON_SECRET')?.trim()
  if (!cronSecret) {
    console.error('refill-reminders misconfigured: CRON_SECRET is unset')
    return new Response('Server misconfigured', { status: 500 })
  }
  if (!timingSafeBearerMatch(req.headers.get('Authorization'), cronSecret)) {
    return new Response('Unauthorized', { status: 401 })
  }

  try {
    const todayIst = formatIstDate()

    const { data: reminders, error: remErr } = await supabaseAdmin
      .from('refill_reminders')
      .select(`
        id,
        clinic_id,
        remind_on,
        medicine_name,
        customers ( id, name, phone ),
        medicines ( name )
      `)
      .lte('remind_on', todayIst)
      .eq('is_sent', false)
      .is('deleted_at', null)

    if (remErr) throw remErr
    if (!reminders?.length) {
      return new Response(JSON.stringify({ sent: 0, reminders_processed: 0 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    }

    const byClinic = reminders.reduce((acc: Record<string, any[]>, r: any) => {
      if (!acc[r.clinic_id]) acc[r.clinic_id] = []
      acc[r.clinic_id].push(r)
      return acc
    }, {})

    const whatsappApiKey = Deno.env.get('WHATSAPP_API_KEY')?.trim()
    const pushMessages: any[] = []
    const pushIdsByClinic = new Map<string, string[]>()
    const whatsappSentIds = new Set<string>()

    for (const [clinicId, clinicReminders] of Object.entries(byClinic)) {
      const { data: tokens } = await supabaseAdmin
        .from('device_tokens')
        .select('expo_push_token')
        .eq('clinic_id', clinicId)
        .eq('is_active', true)

      const pushTokens = (tokens || []).map((t: any) => t.expo_push_token).filter(Boolean)

      const { data: clinic } = whatsappApiKey
        ? await supabaseAdmin.from('clinics').select('name, phone').eq('id', clinicId).maybeSingle()
        : { data: null }

      const byCustomer = clinicReminders.reduce((acc: Record<string, any>, r: any) => {
        const custId = r.customers?.id
        if (!custId) return acc
        if (!acc[custId]) acc[custId] = { customer: r.customers, medicines: [] as string[], ids: [] as string[] }
        const medName = r.medicines?.name || r.medicine_name
        if (medName) acc[custId].medicines.push(medName)
        acc[custId].ids.push(r.id)
        return acc
      }, {})

      for (const { customer, medicines, ids } of Object.values(byCustomer)) {
        const medList =
          medicines.slice(0, 3).join(', ') +
          (medicines.length > 3 ? ` +${medicines.length - 3} more` : '')

        if (pushTokens.length > 0) {
          for (const token of pushTokens) {
            pushMessages.push({
              to: token,
              title: `💊 Refill Reminder — ${customer.name}`,
              body: `Time to refill: ${medList || 'your prescription'}`,
              data: {
                type: 'refill',
                clinic_id: clinicId,
                customer_id: customer.id,
              },
              channelId: 'reminders',
              priority: 'default',
            })
          }
          const list = pushIdsByClinic.get(clinicId) || []
          list.push(...ids)
          pushIdsByClinic.set(clinicId, list)
        }

        if (whatsappApiKey && clinic && customer.phone) {
          const normalizedPhone = normalizeIndianPhone(customer.phone)
          if (!normalizedPhone) continue

          try {
            const resp = await fetch('https://api.interakt.ai/v1/public/message/', {
              method: 'POST',
              headers: {
                'Authorization': `Basic ${whatsappApiKey}`,
                'Content-Type': 'application/json',
              },
              signal: AbortSignal.timeout(10_000),
              body: JSON.stringify({
                countryCode: '+91',
                phoneNumber: normalizedPhone,
                callbackData: 'medpos_notification',
                type: 'Template',
                template: {
                  name: 'refill_reminder',
                  languageCode: 'en',
                  bodyValues: [
                    customer.name,
                    medList || 'your medication',
                    clinic.name,
                    clinic.phone || '',
                  ],
                },
              }),
            })
            if (resp.ok) {
              for (const id of ids) whatsappSentIds.add(id)
            }
            await new Promise((resolve) => setTimeout(resolve, 200))
          } catch (err) {
            console.error('WhatsApp dispatch failed:', err)
          }
        }
      }
    }

    const processedIds = new Set<string>(whatsappSentIds)
    if (pushMessages.length > 0) {
      await sendPushNotifications(pushMessages)
      for (const ids of pushIdsByClinic.values()) {
        for (const id of ids) processedIds.add(id)
      }
    }

    const sentIds = Array.from(processedIds)
    if (sentIds.length > 0) {
      await supabaseAdmin
        .from('refill_reminders')
        .update({ is_sent: true, sent_at: new Date().toISOString() })
        .in('id', sentIds)
    }

    return new Response(
      JSON.stringify({ sent: pushMessages.length, reminders_processed: sentIds.length }),
      { headers: { 'Content-Type': 'application/json' } },
    )
  } catch (err: any) {
    console.error('refill-reminders error:', err)
    return new Response(JSON.stringify({ error: 'Failed to process refill reminders' }), {
      status: 500,
      headers: { 'Content-Type': 'application/json' },
    })
  }
})
