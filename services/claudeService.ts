import Anthropic from '@anthropic-ai/sdk';
import JSZip from 'jszip';
import type { InvoiceData, ExtractedData } from '../types';

const apiKey = import.meta.env.VITE_ANTHROPIC_API_KEY;
if (!apiKey) {
  throw new Error("VITE_ANTHROPIC_API_KEY environment variable is not set.");
}

const client = new Anthropic({
  apiKey,
  dangerouslyAllowBrowser: true,
});

const MODEL = 'claude-haiku-4-5';
const MAX_IMAGE_DIMENSION = 1568;
const CLAUDE_SUPPORTED_IMAGE_FORMATS = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];

class RateLimiter {
  private timestamps: number[] = [];
  private currentMaxRPM: number;
  private readonly absoluteMinRPM = 10;
  private readonly absoluteMaxRPM: number;
  private consecutiveSuccesses = 0;
  private readonly recoveryThreshold = 10;

  constructor(maxRPM: number) {
    this.currentMaxRPM = maxRPM;
    this.absoluteMaxRPM = maxRPM;
  }

  async waitForSlot(): Promise<void> {
    const now = Date.now();
    const windowStart = now - 60_000;
    while (this.timestamps.length > 0 && this.timestamps[0] <= windowStart) {
      this.timestamps.shift();
    }

    if (this.timestamps.length >= this.currentMaxRPM) {
      const oldest = this.timestamps[0];
      const waitMs = oldest + 60_000 - now + 100;
      if (waitMs > 0) {
        console.log(`[RateLimiter] Throttling — waiting ${Math.round(waitMs / 1000)}s (${this.currentMaxRPM} RPM)`);
        await new Promise(r => setTimeout(r, waitMs));
      }
    }
    this.timestamps.push(Date.now());
  }

  reportSuccess(): void {
    this.consecutiveSuccesses++;
    if (this.consecutiveSuccesses >= this.recoveryThreshold && this.currentMaxRPM < this.absoluteMaxRPM) {
      this.currentMaxRPM = Math.min(this.currentMaxRPM + 2, this.absoluteMaxRPM);
      this.consecutiveSuccesses = 0;
      console.log(`[RateLimiter] Recovered — RPM raised to ${this.currentMaxRPM}`);
    }
  }

  reportRateLimit(): void {
    this.consecutiveSuccesses = 0;
    const newRPM = Math.max(this.absoluteMinRPM, Math.floor(this.currentMaxRPM * 0.6));
    if (newRPM !== this.currentMaxRPM) {
      console.warn(`[RateLimiter] Rate limit hit — RPM ${this.currentMaxRPM} → ${newRPM}`);
      this.currentMaxRPM = newRPM;
    }
  }
}

const rateLimiter = new RateLimiter(40);

const fileToBase64 = (file: File | Blob): Promise<string> =>
  new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => resolve((reader.result as string).split(',')[1]);
    reader.onerror = () => reject(new Error(`FileReader failed for "${(file as File).name ?? 'blob'}"`));
    reader.readAsDataURL(file);
  });

async function resizeImageIfNeeded(base64: string, mimeType: string): Promise<{ data: string; mediaType: 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp' }> {
  const normalizedMime = CLAUDE_SUPPORTED_IMAGE_FORMATS.includes(mimeType) ? mimeType : 'image/png';

  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      const { width, height } = img;
      const maxDim = Math.max(width, height);

      if (maxDim <= MAX_IMAGE_DIMENSION && CLAUDE_SUPPORTED_IMAGE_FORMATS.includes(mimeType)) {
        resolve({ data: base64, mediaType: mimeType as any });
        return;
      }

      const scale = Math.min(1, MAX_IMAGE_DIMENSION / maxDim);
      const canvas = document.createElement('canvas');
      canvas.width = Math.round(width * scale);
      canvas.height = Math.round(height * scale);
      const ctx = canvas.getContext('2d');
      if (!ctx) {
        reject(new Error('Failed to get canvas context'));
        return;
      }
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);

      const outMime = normalizedMime === 'image/png' ? 'image/jpeg' : normalizedMime;
      const quality = outMime === 'image/jpeg' || outMime === 'image/webp' ? 0.85 : undefined;
      const dataUrl = canvas.toDataURL(outMime, quality);
      resolve({ data: dataUrl.split(',')[1], mediaType: outMime as any });
    };
    img.onerror = () => reject(new Error(`Failed to load image (${mimeType})`));
    img.src = `data:${mimeType};base64,${base64}`;
  });
}

const extractTextFromDocx = async (file: File): Promise<string> => {
  const arrayBuffer = await file.arrayBuffer();
  if (window.mammoth) {
    const result = await window.mammoth.extractRawText({ arrayBuffer });
    return result.value;
  }
  throw new Error('Mammoth library not loaded for DOCX processing.');
};

const extractImagesFromDocx = async (file: File): Promise<{ data: string; mediaType: 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp' }[]> => {
  try {
    const arrayBuffer = await file.arrayBuffer();
    const zip = await JSZip.loadAsync(arrayBuffer);
    const images: { data: string; mediaType: any }[] = [];
    const imagePaths = Object.keys(zip.files).filter(p => p.startsWith('word/media/'));

    for (const imagePath of imagePaths) {
      const data = await zip.file(imagePath)?.async('base64');
      if (!data) continue;
      const ext = imagePath.split('.').pop()?.toLowerCase();
      let mimeType = 'image/jpeg';
      if (ext === 'png') mimeType = 'image/png';
      else if (ext === 'gif') mimeType = 'image/gif';
      else if (ext === 'webp') mimeType = 'image/webp';
      try {
        const resized = await resizeImageIfNeeded(data, mimeType);
        images.push(resized);
      } catch (e) {
        console.warn(`[ClaudeService] Skipping image ${imagePath}:`, e);
      }
    }
    return images;
  } catch (error) {
    console.warn('Error extracting images from DOCX:', error);
    return [];
  }
};

const extractTextFromXlsx = async (file: File): Promise<string> => {
  const arrayBuffer = await file.arrayBuffer();
  if (window.XLSX) {
    const workbook = window.XLSX.read(arrayBuffer, { type: 'array' });
    let text = '';
    workbook.SheetNames.forEach((sheetName: string) => {
      const sheet = workbook.Sheets[sheetName];
      text += window.XLSX!.utils.sheet_to_csv(sheet) + '\n';
    });
    return text;
  }
  throw new Error('SheetJS library not loaded for XLSX processing.');
};

const getDeliveryNoteNumber = (fileName: string): string => {
  const match = fileName.match(/^[\d\w_-]+/);
  return match ? match[0] : 'N/A';
};

const SYSTEM_PROMPT = `Eres un extractor experto de facturas. Extrae TODAS las facturas del documento usando la herramienta extract_invoices.

REGLAS CRÍTICAS:

CANTIDAD (quantity) — REVISA SIEMPRE LAS MINIATURAS:
- Texto explícito ("Qty: 5", "3 piezas") → ese número.
- Número en círculo/paréntesis junto a la miniatura ("3", "(3)", "x3") = quantity de la fila (NO 1). Ej: Amazon muestra "3" en círculo bajo la imagen → quantity=3, unitPrice=precio_unit×3.
- Badge "+X" = aditivo: 3 imágenes + "+3" = 6.
- Si quantity=1 y la suma de unitPrice no llega al subtotal → casi seguro hay un badge numérico que no leíste.

RECONOCIMIENTO VISUAL (item):
- Personas vestidas = prenda que llevan.
- Categoría genérica en ESPAÑOL, 1-2 palabras: VESTIDO, CONJUNTO, POLO, PANTALÓN, PIJAMA, CASACA, SUDADERA, BODY, ROPA DE BEBÉ, ZAPATILLAS.

MÚLTIPLES GRUPOS:
- Busca "Parte X de N" / "Page X of N" — extrae N lineItems.
- Un grupo puede partirse entre páginas — revisa TODAS.

DISTRIBUCIÓN DE PRECIOS:
- Si no hay precio por fila: unitPrice = (quantity_fila / total_items) × gran_total.
- unitPrice = VALOR TOTAL de la fila, no por unidad.

NO AGRUPAR NI INVENTAR FILAS:
- Una lineItem por cada FILA de productos, sin fusionar filas con mismo item/brand/model.
- PROHIBIDO crear lineItems tipo "diferencia", "ajuste de monto", "otros artículos" para cuadrar totales. Si Σ unitPrice + adjustmentAmount ≠ total, NO inventes filas: recalcula QUANTITY de los productos reales (revisa badges numéricos en miniaturas).
- Verifica al final: Σ unitPrice + adjustmentAmount = total (margen 1%).

MÚLTIPLES FACTURAS:
- Un documento puede tener varias (invoiceNumber/fecha/vendedor distintos).
- Devuelve cada una como objeto separado en invoices[].
- Ignora DNIs/portadas al inicio.

CAMPOS:
- documentType: "Affidavit" SOLO si contiene "DECLARACIÓN JURADA" / "bajo juramento". Todo lo demás = "Invoice".
- businessName: TIENDA emisora — eBay, Amazon, Ross Dress for Less, Apple Store, Walmart, Burlington, Victoria's Secret, Guess, Disney, Lattafa, Michael Kors, etc. Buscar en orden: logo cabecera → logo pie → texto "Sold by"/"Order from"/"Tu pedido en" → dominio email (amazon.com→Amazon). NO es: seller third-party de marketplace (Amazon "Sold by X" sigue siendo Amazon), cliente, cajero/firma, banco/PayPal/Stripe, transportista, ni la marca del producto (Lattafa vendido en Amazon → businessName=Amazon, brand=Lattafa). null si no hay evidencia.
- pairs: "2U" para zapatos/guantes/calcetines; "U" para ropa.
- date: formato EXACTO dd/MM/yyyy.
- country: ISO alpha-2 (US, PE, CN). Default "US" si currency=USD.
- adjustmentAmount: SUMA de impuestos (IGV/VAT/Tax) + envío (signo +) + descuentos/envío gratuito (signo −) en moneda original. Estas líneas NUNCA van como lineItem. NO el subtotal. 0 si no aplica.
- invoiceNumber: prioriza "Order Number"/"PO Number"/"Order #" si existen.

Si un campo no se encuentra, infiere del contexto antes de devolver null.`;

const extractionTool: Anthropic.Tool = {
  name: 'extract_invoices',
  description: 'Extrae todas las facturas encontradas en el documento',
  input_schema: {
    type: 'object',
    properties: {
      invoices: {
        type: 'array',
        description: 'Lista de facturas en el documento',
        items: {
          type: 'object',
          properties: {
            invoiceNumber: { type: 'string', description: 'Número de factura / Order Number / PO Number' },
            date: { type: 'string', description: 'Fecha en formato dd/MM/yyyy' },
            businessName: { type: ['string', 'null'], description: 'Tienda emisora (logo o dominio). No el seller third-party ni la marca del producto. null si no hay evidencia.' },
            customerName: { type: ['string', 'null'], description: 'Nombre del cliente facturado' },
            client: { type: ['string', 'null'], description: 'Cliente (puede diferir del customerName)' },
            country: { type: ['string', 'null'], description: 'País origen ISO 3166-1 alpha-2' },
            currency: { type: 'string', description: 'Código moneda (USD, EUR, PEN)' },
            total: { type: 'number', description: 'Total en moneda original' },
            totalUSD: { type: 'number', description: 'Total convertido a USD' },
            adjustmentAmount: { type: ['number', 'null'], description: 'Impuestos + envío + descuentos (moneda original). 0 si no hay.' },
            adjustmentAmountUSD: { type: ['number', 'null'], description: 'adjustmentAmount en USD' },
            documentType: { type: 'string', enum: ['Invoice', 'Affidavit'], description: 'Tipo de documento' },
            lineItems: {
              type: 'array',
              description: 'Solo PRODUCTOS. Una por fila, sin agrupar. NUNCA envío, impuestos, ni descuentos (esos van en adjustmentAmount).',
              items: {
                type: 'object',
                properties: {
                  item: { type: 'string', description: 'Categoría genérica en español, 1-2 palabras' },
                  brand: { type: ['string', 'null'] },
                  model: { type: ['string', 'null'], description: 'Detalles/diseño del producto' },
                  pairs: { type: 'string', enum: ['U', '2U'], description: '2U para zapatos/guantes, U para ropa' },
                  quantity: { type: 'integer', description: 'Cantidad de la fila' },
                  unitPrice: { type: 'number', description: 'Valor total de la fila (moneda original)' },
                  unitPriceUSD: { type: 'number', description: 'unitPrice en USD' },
                },
                required: ['item', 'pairs', 'quantity', 'unitPrice', 'unitPriceUSD'],
              },
            },
          },
          required: ['invoiceNumber', 'date', 'currency', 'total', 'totalUSD', 'documentType', 'lineItems'],
        },
      },
    },
    required: ['invoices'],
  } as Anthropic.Tool['input_schema'],
};

export const extractInvoiceData = async (file: File): Promise<InvoiceData[]> => {
  const deliveryNoteNumber = getDeliveryNoteNumber(file.name);
  const userContextText = `Contexto: deliveryNoteNumber=${deliveryNoteNumber}. Analiza este documento completamente y extrae todas las facturas.`;

  try {
    const contentBlocks: Anthropic.ContentBlockParam[] = [{ type: 'text', text: userContextText }];
    const ext = file.name.toLowerCase().split('.').pop();

    if (ext === 'docx' || ext === 'doc') {
      const text = await extractTextFromDocx(file);
      contentBlocks.push({ type: 'text', text: `Contenido del documento:\n${text}` });
      const images = await extractImagesFromDocx(file);
      for (const img of images) {
        contentBlocks.push({
          type: 'image',
          source: { type: 'base64', media_type: img.mediaType, data: img.data },
        });
      }
    } else if (ext === 'xlsx' || ext === 'xls') {
      const text = await extractTextFromXlsx(file);
      contentBlocks.push({ type: 'text', text: `Contenido de la hoja:\n${text}` });
    } else if (ext === 'pdf') {
      const base64 = await fileToBase64(file);
      contentBlocks.push({
        type: 'document',
        source: { type: 'base64', media_type: 'application/pdf', data: base64 },
      });
    } else {
      const base64 = await fileToBase64(file);
      const mimeType = file.type || 'image/png';
      const resized = await resizeImageIfNeeded(base64, mimeType);
      contentBlocks.push({
        type: 'image',
        source: { type: 'base64', media_type: resized.mediaType, data: resized.data },
      });
    }

    await rateLimiter.waitForSlot();

    const response = await client.messages.create({
      model: MODEL,
      max_tokens: 4096,
      system: SYSTEM_PROMPT,
      tools: [extractionTool],
      tool_choice: { type: 'tool', name: 'extract_invoices' },
      messages: [{ role: 'user', content: contentBlocks }],
    });

    rateLimiter.reportSuccess();

    const toolUse = response.content.find((b): b is Anthropic.ToolUseBlock => b.type === 'tool_use');
    if (!toolUse) {
      throw new Error('Modelo no devolvió tool_use con los datos extraídos');
    }

    const input = toolUse.input as { invoices: ExtractedData[] };
    if (!input?.invoices || !Array.isArray(input.invoices)) {
      throw new Error('Respuesta del modelo no contiene array de facturas');
    }

    return input.invoices.map(data => ({
      fileName: file.name,
      deliveryNoteNumber,
      status: 'success' as const,
      data,
    }));
  } catch (error: any) {
    const errMsg = typeof error?.message === 'string' ? error.message : String(error);
    const isRateLimit = error instanceof Anthropic.RateLimitError || error?.status === 429;
    const isRetryable =
      isRateLimit ||
      error instanceof Anthropic.InternalServerError ||
      error?.status === 503 || error?.status === 529 ||
      errMsg.includes('overloaded') || errMsg.includes('rate limit');

    if (isRateLimit) rateLimiter.reportRateLimit();

    if (isRetryable) {
      const retryableError = new Error(errMsg);
      (retryableError as any).retryable = true;
      const headers = error?.headers;
      let rawRetryAfter: string | null | undefined = null;
      if (headers && typeof headers.get === 'function') {
        rawRetryAfter = headers.get('retry-after');
      } else if (headers && typeof headers === 'object') {
        rawRetryAfter = headers['retry-after'] ?? headers['Retry-After'];
      }
      if (rawRetryAfter) {
        const seconds = parseInt(rawRetryAfter, 10);
        if (!isNaN(seconds) && seconds > 0) {
          (retryableError as any).retryAfter = seconds;
        }
      }
      throw retryableError;
    }

    console.error(`Error procesando ${file.name}:`, error);
    return [{
      fileName: file.name,
      deliveryNoteNumber,
      status: 'error',
      error: errMsg,
    }];
  }
};
