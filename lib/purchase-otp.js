'use strict'
const axios = require('axios')
function purchaseSpec({productId, productName, items}) {
 if (!/netflix/i.test(`${productId} ${productName}`)) return undefined
 const emails = items.map(x => String(x).split('|')[0].trim().toLowerCase())
 // Preserve separate purchased slots, even when their email is identical.
 return { accounts: emails.map(email => ({email, state: 'pending'})) }
}
async function prepareDelivery(delivery, db, post = axios.post) {
 const payload = JSON.parse(JSON.stringify(delivery.payload))
 const spec = payload.otpPurchase
 if (!spec) return payload
 const save = async () => {
  const r = await db.query(`UPDATE delivery_outbox SET payload=$3::jsonb WHERE id=$1 AND claim_token=$2 AND status='sending' RETURNING id`, [delivery.id, delivery.claim_token, JSON.stringify(payload)])
  if (!r.rows[0]) throw new Error('OTP delivery claim lost')
 }
 for (const account of spec.accounts) {
  if (account.state === 'ready' || account.state === 'unsupported') continue
  // Unknown outcome is never automatically issued again: prevents double tokens after a crash/timeout.
  if (account.state === 'requesting' || account.state === 'uncertain') throw new Error('OTP issuance requires manual review')
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(account.email)) { account.state='unsupported'; continue }
  if (!process.env.OTP_BOT_API_KEY) { const e=new Error('OTP integration unavailable');e.preSend=true;throw e }
  account.state='requesting'; await save()
  try {
   const {data} = await post('https://otp.ghzm.us/api/integrations/wa/otp-tokens', {email:account.email}, {timeout:15000,headers:{Authorization:`Bearer ${process.env.OTP_BOT_API_KEY}`}})
   if (!data.token || data.email !== account.email) throw new Error('Invalid OTP response')
   account.token=data.token; account.state='ready'; await save()
  } catch (error) {
   if (error.response?.status===400) { account.state='unsupported'; await save(); continue }
   if ([401,429].includes(error.response?.status)) { account.state='pending';await save();const e=new Error('OTP API rejected before issuance');e.preSend=true;throw e }
   account.state='uncertain'; await save(); throw new Error('OTP issuance uncertain; manual review required')
  }
 }
 const blocks=spec.accounts.map(a=>a.state==='ready' ? `📧 ${a.email}\n🔑 Token OTP: ${a.token}` : `📧 ${a.email}\n⚠️ Token otomatis tidak tersedia untuk email ini. Hubungi admin.`)
 payload.text += `\n\n*🔑 AKSES OTP NETFLIX*\n${blocks.join('\n\n')}\n\nBuka https://otp.ghzm.us, masukkan email dan token, pilih *Netflix*. Mulai menunggu, lalu minta OTP dari Netflix. Setelah ditemukan, tekan *Buka pesan*.\nToken sekali buka pesan. Jika belum masuk, tekan *Retry*; token tetap berlaku selama pesan belum dibuka.`
 delete payload.otpPurchase
 return payload
}
module.exports={purchaseSpec,prepareDelivery}
