'use strict'
const axios = require('axios')
const { canUseAdminCommand } = require('./health')
function template(email, token) {
 return `✅ *Token OTP Berhasil Dibuat*\n\n📧 Email: ${email}\n🔑 Token: ${token}\n🌐 https://otp.ghzm.us\n\n*Cara mengambil OTP:*\n1. Buka link di atas.\n2. Masukkan email dan token.\n3. Pilih ChatGPT, Zoom, atau Netflix.\n4. Mulai menunggu, lalu minta OTP dari layanan tersebut.\n5. Setelah ditemukan, tekan *Buka pesan*.\n\n⚠️ Token hanya untuk sekali buka pesan.\nJika 1 menit belum masuk, tekan *Retry*, lalu minta OTP baru. Token tetap bisa dipakai selama pesan belum dibuka.`
}
async function handleAddToken({ isOwner, isGroup, isGroupAdmin, email, reply, post = axios.post }) {
 if (!canUseAdminCommand({ isOwner, isGroup, isGroupAdmin })) return reply('❌ Perintah ini hanya untuk admin.')
 email = (email || '').trim().toLowerCase()
 if (!/^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9.-]+\.[a-z]{2,}$/i.test(email) || email.length > 254) return reply('Format: addtoken email@mail.com')
 if (!process.env.OTP_BOT_API_KEY) return reply('❌ Integrasi OTP belum dikonfigurasi.')
 try {
  const { data } = await post('https://otp.ghzm.us/api/integrations/wa/otp-tokens', { email }, { timeout: 15000, headers: { Authorization: `Bearer ${process.env.OTP_BOT_API_KEY}` } })
  if (!data.token || data.email !== email) throw new Error('Invalid response')
  return reply(template(data.email, data.token))
 } catch (error) {
  return reply(error.response?.status === 400 ? '❌ Email/domain tidak diizinkan. Periksa email yang dimasukkan.' : '❌ Gagal membuat token OTP. Coba lagi nanti atau hubungi owner.')
 }
}
module.exports = { handleAddToken, template }
