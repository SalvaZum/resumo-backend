import express from "express";
import cors from "cors";
import crypto from "crypto";
import { MercadoPagoConfig, Preference, Payment } from "mercadopago";
import dotenv from "dotenv";

dotenv.config();

const requeridas = [
    "MP_ACCESS_TOKEN", "BREVO_API_KEY", "MAIL_FROM", "MP_WEBHOOK_SECRET",
    "FIREBASE_PROJECT_ID", "FRONTEND_URL", "BACKEND_URL", "GITHUB_TOKEN",
];
const faltantes = requeridas.filter((k) => !process.env[k]);
if (faltantes.length) {
    console.error("Faltan variables de entorno:", faltantes.join(", "));
    process.exit(1);
}

const PORT = process.env.PORT;
const FRONTEND_URL = process.env.FRONTEND_URL;
const BACKEND_URL = process.env.BACKEND_URL;

// ------------------------------------------------------------
// Mercado Pago
// ------------------------------------------------------------
const client = new MercadoPagoConfig({ accessToken: process.env.MP_ACCESS_TOKEN });

// ------------------------------------------------------------
// Envío de mails por API HTTP (Brevo).
// Render (plan gratis) bloquea SMTP, por eso no usamos nodemailer.
// ------------------------------------------------------------
async function enviarEmail({ to, subject, text, attachments = [] }) {
    const respuesta = await fetch("https://api.brevo.com/v3/smtp/email", {
        method: "POST",
        headers: {
            "api-key": process.env.BREVO_API_KEY,
            "Content-Type": "application/json",
            Accept: "application/json",
        },
        body: JSON.stringify({
            sender: {
                name: process.env.MAIL_FROM_NAME || "Punto Norte",
                email: process.env.MAIL_FROM,
            },
            to: [{ email: to }],
            subject,
            textContent: text,
            attachment: attachments.map((a) => ({
                name: a.filename,
                content: a.content.toString("base64"),
            })),
        }),
        signal: AbortSignal.timeout(30000),
    });

    if (!respuesta.ok) {
        const detalle = await respuesta.text();
        throw new Error(`Brevo respondió ${respuesta.status}: ${detalle}`);
    }
    return respuesta.json();
}

// ------------------------------------------------------------
// Express
// ------------------------------------------------------------
const app = express();
app.use(express.urlencoded({ extended: false }));
app.use(express.json());
app.use(cors());

// ------------------------------------------------------------
// Helpers
// ------------------------------------------------------------
const emailValido = (e) => typeof e === "string" && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e.trim());

// Solo URLs https de raw.githubusercontent.com que terminen en .pdf
const urlPdfValida = (s) => {
    if (typeof s !== "string" || s.length > 500) return false;
    try {
        const u = new URL(s);
        return (
            u.protocol === "https:" &&
            u.hostname === "raw.githubusercontent.com" &&
            /\.pdf$/i.test(u.pathname)
        );
    } catch {
        return false;
    }
};

const nombreArchivoSeguro = (s) =>
    String(s).replace(/[\\/:*?"<>|]/g, "").trim().slice(0, 100) || "resumen";

async function obtenerPdfBuffer(pdfUrl) {
    const response = await fetch(pdfUrl, {
        headers: { Authorization: `token ${process.env.GITHUB_TOKEN}` },
        signal: AbortSignal.timeout(30000),
    });
    if (!response.ok) {
        throw new Error(`No se pudo descargar el PDF (${response.status})`);
    }
    return Buffer.from(await response.arrayBuffer());
}

// Busca el email del comprador en todos los lugares donde MP puede traerlo
function obtenerEmailComprador(pago) {
    const candidatos = [
        pago.payer?.email,
        pago.additional_info?.payer?.email,
        pago.metadata?.email,
    ];
    return candidatos.find(emailValido)?.trim() || null;
}

// Idempotencia en memoria (se pierde si Render reinicia el servicio)
const pagosProcesados = new Set();
const pagosEnProceso = new Set();

// Validación de firma del webhook (solo si definís MP_WEBHOOK_SECRET)
function firmaValida(req) {
    const secret = process.env.MP_WEBHOOK_SECRET;
    if (!secret) return false;

    const xSignature = req.get("x-signature");
    const xRequestId = req.get("x-request-id");
    if (!xSignature) return false;

    let ts, v1;
    for (const part of xSignature.split(",")) {
        const [k, v] = part.split("=").map((s) => s.trim());
        if (k === "ts") ts = v;
        if (k === "v1") v1 = v;
    }
    if (!ts || !v1) return false;

    const dataId = String(req.query["data.id"] ?? req.body?.data?.id ?? "").toLowerCase();

    let manifest = "";
    if (dataId) manifest += `id:${dataId};`;
    if (xRequestId) manifest += `request-id:${xRequestId};`;
    manifest += `ts:${ts};`;

    const esperado = crypto.createHmac("sha256", secret).update(manifest).digest("hex");
    try {
        return crypto.timingSafeEqual(Buffer.from(esperado), Buffer.from(v1));
    } catch {
        return false;
    }
}

async function obtenerProducto(id) {
    const sid = String(id ?? "");
    if (!/^[A-Za-z0-9_-]{1,100}$/.test(sid)) return null;

    const url = `https://firestore.googleapis.com/v1/projects/${process.env.FIREBASE_PROJECT_ID}/databases/(default)/documents/resumenes/${encodeURIComponent(sid)}`;
    const r = await fetch(url, { signal: AbortSignal.timeout(10000) });
    if (r.status === 404) return null;
    if (!r.ok) throw new Error(`Firestore respondió ${r.status}`);

    const { fields = {} } = await r.json();
    const price = Number(fields.price?.integerValue ?? fields.price?.doubleValue);
    const title = fields.title?.stringValue;
    const pdfUrl = fields.urlPDF?.stringValue;

    if (!title || !(price > 0) || !urlPdfValida(pdfUrl)) return null;
    return { id: sid, title, price, pdfUrl };
}

// ------------------------------------------------------------
// POST /create_preference
// Recibe lo que manda tu frontend: { title, price, id }
// ------------------------------------------------------------
app.post("/create_preference", async (req, res) => {
    try {
        const producto = await obtenerProducto(req.body?.id);
        if (!producto) {
            return res.status(404).json({ error: "Resumen no encontrado" });
        }
        const { id, title, price, pdfUrl } = producto;

        const body = {
            items: [{ id, title, unit_price: price, quantity: 1, currency_id: "ARS" }],
            external_reference: `${id}-${Date.now()}`,
            metadata: { product_id: id, title, pdf_url: pdfUrl },
            back_urls: {
                success: `${FRONTEND_URL}/`,
                failure: `${FRONTEND_URL}/`,
                pending: `${FRONTEND_URL}/`,
            },
            notification_url: `${BACKEND_URL}/webhook`,
        };

        const result = await new Preference(client).create({ body });
        res.json({ init_point: result.init_point });
    } catch (err) {
        console.error("Error al crear la preferencia:", JSON.stringify(err, null, 2));
        res.status(500).json({ error: "Error al crear la preferencia de pago" });
    }
});

// ------------------------------------------------------------
// POST /webhook
// ------------------------------------------------------------
app.post("/webhook", async (req, res) => {

    if (!firmaValida(req)) {
        console.error("❌ Firma de webhook inválida");
        return res.sendStatus(401);
    }

    // Respondemos 200 ya para que MP no reintente mientras procesamos
    res.status(200).send("Webhook recibido");

    try {
        const paymentId = req.body?.data?.id || req.query["data.id"] || req.body?.id;
        const topic = req.body?.type || req.body?.topic || req.query?.type;

        if (!paymentId || topic !== "payment") return;

        const key = String(paymentId);
        if (pagosProcesados.has(key) || pagosEnProceso.has(key)) {
            return;
        }
        pagosEnProceso.add(key);

        try {
            const pago = await new Payment(client).get({ id: key });

            if (pago.status !== "approved") return;

            const productId = pago.metadata?.product_id ?? pago.additional_info?.items?.[0]?.id;
            const titulo = pago.metadata?.title ?? pago.additional_info?.items?.[0]?.title ?? "Resumen";

            const pdfUrl = pago.metadata?.pdf_url;
            if (!urlPdfValida(pdfUrl)) {
                console.error(`❌ Pago ${key}: pdf_url inválida o ausente en metadata (producto ${productId})`, pdfUrl);
                return;
            }
            const emailComprador = obtenerEmailComprador(pago);

            const pdfBuffer = await obtenerPdfBuffer(pdfUrl);
            const adjunto = [{ filename: `${nombreArchivoSeguro(titulo)}.pdf`, content: pdfBuffer }];

            if (emailComprador) {
                await enviarEmail({
                    to: emailComprador,
                    subject: `¡Tu resumen de ${titulo} ya está aquí! 🎓`,
                    text: `¡Hola! Gracias por tu compra. Adjunto a este correo encontrarás tu resumen de ${titulo} en formato PDF.`,
                    attachments: adjunto,
                });
            } else {
                // Respaldo: MP no devolvió email. Te lo mandamos a vos para que lo reenvíes.
                console.error(`⚠️ Pago ${key} sin email del comprador. Se envía el PDF al dueño.`);
                await enviarEmail({
                    to: process.env.MAIL_FROM,
                    subject: `⚠️ Pago ${key} aprobado SIN email del comprador`,
                    text:
                        `Mercado Pago no informó el email del comprador.\n` +
                        `Producto: ${titulo}\n` +
                        `Pago: ${key}\n` +
                        `Nombre: ${pago.payer?.first_name ?? "-"} ${pago.payer?.last_name ?? ""}\n` +
                        `Documento: ${pago.payer?.identification?.number ?? "-"}\n\n` +
                        `Reenviale el PDF adjunto manualmente.`,
                    attachments: adjunto,
                });
            }

            pagosProcesados.add(key);
        } finally {
            pagosEnProceso.delete(key);
        }
    } catch (error) {
        console.error("❌ Error al procesar el webhook:", error);
    }
});

app.listen(PORT, () => {
    console.log(`El servidor corre en el puerto ${PORT}`);
});