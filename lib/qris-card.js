const fs = require('fs')
const path = require('path')
const { createCanvas, loadImage, registerFont } = require('canvas')
registerFont(path.join(__dirname, '../assets/fonts/Manrope.ttf'), { family: 'Manrope' })
const WIDTH = 1080
const HEIGHT = 1920
const QR_BOX = Object.freeze({ x: 130, y: 470, width: 820, height: 820 })
function box(ctx,x,y,w,h,r,color) { ctx.fillStyle=color;ctx.beginPath();ctx.roundRect(x,y,w,h,r);ctx.fill() }
function fitted(ctx,text,size,maxWidth,weight='normal') {
  do { ctx.font=`${weight} ${size}px Manrope`; if(ctx.measureText(text).width<=maxWidth) break; size-- } while(size>8)
}
async function createQrisCard({ qr, amount, orderId = '', expiresAt, type = 'deposit', outputPath }) {
  if (!qr) throw new TypeError('qr wajib diisi')
  if (!Number.isFinite(Number(amount)) || Number(amount)<=0) throw new TypeError('amount harus lebih dari 0')
  const expiry=expiresAt instanceof Date?expiresAt:new Date(expiresAt)
  if(Number.isNaN(expiry.getTime())) throw new TypeError('expiresAt tidak valid')
  const image=await loadImage(Buffer.isBuffer(qr)?qr:await fs.promises.readFile(qr))
  const canvas=createCanvas(WIDTH,HEIGHT),ctx=canvas.getContext('2d')
  ctx.fillStyle='#F1F5F9';ctx.fillRect(0,0,WIDTH,HEIGHT)
  const gradient=ctx.createLinearGradient(0,0,1080,440)
  gradient.addColorStop(0,'#0F172A');gradient.addColorStop(1,'#172B4D')
  ctx.fillStyle=gradient;ctx.fillRect(0,0,1080,440)
  ctx.save();ctx.beginPath();ctx.rect(0,0,1080,440);ctx.clip()
  for(let i=0;i<3;i++){ctx.strokeStyle=`rgba(148,181,230,${0.06+i*0.02})`;ctx.lineWidth=2;ctx.beginPath();ctx.ellipse(1030,200,480+i*80,160+i*65,-0.4,0,Math.PI*2);ctx.stroke()}
  ctx.restore()
  // Minimal robot mark, outside the payment QR.
  box(ctx,76,76,76,62,18,'#3B82F6');ctx.strokeStyle='#fff';ctx.lineWidth=4
  ctx.beginPath();ctx.moveTo(114,76);ctx.lineTo(114,62);ctx.stroke()
  for(const x of [99,129]){ctx.fillStyle='#fff';ctx.beginPath();ctx.arc(x,102,5,0,Math.PI*2);ctx.fill()}
  ctx.beginPath();ctx.moveTo(100,120);ctx.lineTo(128,120);ctx.stroke()
  ctx.textAlign='left';ctx.fillStyle='#fff';ctx.font='bold 31px Manrope';ctx.fillText('GIHA SMART BOT',178,119)
  ctx.font='bold 56px Manrope';ctx.fillText(type==='deposit'?'Deposit QRIS':'Pembayaran QRIS',76,237)
  ctx.fillStyle='#CBD5E1';ctx.font='29px Manrope';ctx.fillText('Pindai kode untuk menyelesaikan pembayaran',76,300)
  ctx.shadowColor='rgba(15,23,42,0.09)';ctx.shadowBlur=35;ctx.shadowOffsetY=12
  box(ctx,70,390,940,1390,36,'#FFFFFF')
  ctx.shadowColor='transparent';ctx.shadowBlur=0;ctx.shadowOffsetY=0
  // Keep original QR pixels, nearest-neighbour scaling, plus additional white padding.
  ctx.fillStyle='#fff';ctx.fillRect(QR_BOX.x,QR_BOX.y,820,820)
  ctx.imageSmoothingEnabled=false
  const side=740,scale=Math.min(side/image.width,side/image.height)
  const w=Math.floor(image.width*scale),h=Math.floor(image.height*scale)
  ctx.drawImage(image,QR_BOX.x+40+(side-w)/2,QR_BOX.y+40+(side-h)/2,w,h)
  ctx.textAlign='center';ctx.fillStyle='#64748B';ctx.font='28px Manrope';ctx.fillText('Total pembayaran',540,1370)
  const rupiah=`Rp${Number(amount).toLocaleString('id-ID')}`
  fitted(ctx,rupiah,76,820,'bold');ctx.fillStyle='#0F172A';ctx.fillText(rupiah,540,1472)
  ctx.strokeStyle='#E2E8F0';ctx.lineWidth=2;ctx.beginPath();ctx.moveTo(150,1530);ctx.lineTo(930,1530);ctx.stroke()
  const time=expiry.toLocaleTimeString('id-ID',{timeZone:'Asia/Jakarta',hour:'2-digit',minute:'2-digit',hour12:false}).replace('.',':')
  box(ctx,250,1570,580,76,38,'#EFF6FF')
  ctx.strokeStyle='#3B82F6';ctx.lineWidth=3;ctx.beginPath();ctx.arc(298,1608,15,0,Math.PI*2);ctx.stroke();ctx.beginPath();ctx.moveTo(298,1598);ctx.lineTo(298,1608);ctx.lineTo(305,1612);ctx.stroke()
  ctx.fillStyle='#2563EB';ctx.font='bold 26px Manrope';ctx.fillText(`Berlaku hingga ${time} WIB`,560,1618)
  ctx.fillStyle='#64748B';ctx.font='25px Manrope';ctx.fillText('Pembayaran diverifikasi secara otomatis',540,1700)
  ctx.fillStyle='#64748B';ctx.font='19px Manrope';ctx.fillText('Supported by',540,1736)
  const providerLogo=await loadImage(path.join(__dirname,'../assets/branding/GoPay.png'))
  const logoHeight=30,logoWidth=providerLogo.width*logoHeight/providerLogo.height
  ctx.imageSmoothingEnabled=true
  ctx.drawImage(providerLogo,540-logoWidth/2,1747,logoWidth,logoHeight)
  if(orderId){
    box(ctx,70,1810,940,80,22,'#E2E8F0')
    const text=`ID Transaksi • ${String(orderId)}`
    fitted(ctx,text,24,860);ctx.fillStyle='#64748B';ctx.fillText(text,540,1859)
  }
  const buffer=canvas.toBuffer('image/png')
  if(outputPath){await fs.promises.writeFile(outputPath,buffer);return outputPath}
  return buffer
}
module.exports={createQrisCard,QRIS_CARD_LAYOUT:{width:WIDTH,height:HEIGHT,qrBox:QR_BOX}}
