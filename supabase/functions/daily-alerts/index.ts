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

serve(async (req: Request) => {
  const cronSecret = Deno.env.get('CRON_SECRET')?.trim()
  if (!cronSecret) {
    console.error('daily-alerts misconfigured: CRON_SECRET is unset')
    return new Response('Server misconfigured', { status: 500 })
  }
  if (!timingSafeBearerMatch(req.headers.get('Authorization'), cronSecret)) {
    return new Response('Unauthorized', { status: 401 })
  }

  try {
    const { data: clinics, error: clinicsErr } = await supabaseAdmin
      .from('clinics')
      .select('id, name')
      .eq('is_active', true)
      .is('deleted_at', null)

    if (clinicsErr) throw clinicsErr
    if (!clinics?.length) {
      return new Response(JSON.stringify({ sent: 0, clinics: 0 }), {
        headers: { 'Content-Type': 'application/json' },
      })
    }

    const todayIst = formatIstDate()
    const thirtyDaysOut = formatIstDate(new Date(Date.now() + 30 * 86400000))
    const allMessages: any[] = []

    for (const clinic of clinics) {
      const { data: tokens } = await supabaseAdmin
        .from('device_tokens')
        .select('expo_push_token, user_id')
        .eq('clinic_id', clinic.id)
        .eq('is_active', true)

      if (!tokens?.length) continue
      const pushTokens = tokens.map((t: any) => t.expo_push_token).filter(Boolean)
      if (!pushTokens.length) continue

      // Compute accurate live low-stock medicines directly from medicines + active batches
      const { data: medThresholds } = await supabaseAdmin
        .from('medicines')
        .select('id, low_stock_threshold')
        .eq('clinic_id', clinic.id)
        .eq('is_active', true)
        .is('deleted_at', null)

      const { data: activeBatches } = await supabaseAdmin
        .from('medicine_batches')
        .select('medicine_id, quantity_remaining')
        .eq('clinic_id', clinic.id)
        .is('deleted_at', null)
        .gt('quantity_remaining', 0)

      const stockByMedicine = new Map<string, number>()
      for (const b of activeBatches || []) {
        stockByMedicine.set(
          b.medicine_id,
          (stockByMedicine.get(b.medicine_id) || 0) + Number(b.quantity_remaining || 0),
        )
      }

      let lowStockCount = 0
      for (const med of medThresholds || []) {
        const threshold = Number(med.low_stock_threshold || 10)
        if (threshold > 0 && (stockByMedicine.get(med.id) || 0) <= threshold) {
          lowStockCount++
        }
      }

      // Critical expiry count (within next 30 IST days)
      const { count: expiryCount } = await supabaseAdmin
        .from('medicine_batches')
        .select('*', { count: 'exact', head: true })
        .eq('clinic_id', clinic.id)
        .is('deleted_at', null)
        .lte('expiry_date', thirtyDaysOut)
        .gte('expiry_date', todayIst)
        .gt('quantity_remaining', 0)

      if (lowStockCount > 0) {
        for (const token of pushTokens) {
          allMessages.push({
            to: token,
            title: '⚠️ Low Stock Alert',
            body: `${lowStockCount} medicine${lowStockCount > 1 ? 's are' : ' is'} running low in your pharmacy`,
            data: { type: 'low_stock', clinic_id: clinic.id },
            channelId: 'alerts',
            priority: 'high',
            badge: lowStockCount + (expiryCount || 0),
          })
        }
      }

      if (expiryCount && expiryCount > 0) {
        for (const token of pushTokens) {
          allMessages.push({
            to: token,
            title: '🔴 Expiry Alert',
            body: `${expiryCount} batch${expiryCount > 1 ? 'es' : ''} expiring within 30 days`,
            data: { type: 'expiry', clinic_id: clinic.id },
            channelId: 'alerts',
            priority: 'high',
          })
        }
      }
    }

    if (allMessages.length > 0) {
      await sendPushNotifications(allMessages)
    }

    return new Response(
      JSON.stringify({ sent: allMessages.length, clinics: clinics.length }),
      { headers: { 'Content-Type': 'application/json' } },
    )
  } catch (err: any) {
    console.error('daily-alerts error:', err)
    return new Response(JSON.stringify({ error: 'Failed to process daily alerts' }), {
      status: 500,
      headers: { 'Content-Type': 'application/json' },
    })
  }
})
