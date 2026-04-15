
import { GoogleGenAI, Type } from "@google/genai";
import JSZip from 'jszip';
import type { InvoiceData, ExtractedData } from '../types';

if (!process.env.API_KEY) {
  throw new Error("API_KEY environment variable is not set.");
}

const ai = new GoogleGenAI({ apiKey: process.env.API_KEY });

// Helpers for file processing
const fileToGenerativePart = async (file: File) => {
  const base64EncodedDataPromise = new Promise<string>((resolve) => {
    const reader = new FileReader();
    reader.onloadend = () => resolve((reader.result as string).split(',')[1]);
    reader.readAsDataURL(file);
  });
  return {
    inlineData: { data: await base64EncodedDataPromise, mimeType: file.type },
  };
};

const extractTextFromDocx = async (file: File): Promise<string> => {
  const arrayBuffer = await file.arrayBuffer();
  // @ts-ignore
  if (window.mammoth) {
    // @ts-ignore
    const result = await window.mammoth.extractRawText({ arrayBuffer: arrayBuffer });
    return result.value;
  }
  throw new Error("Mammoth library not loaded for DOCX processing.");
}

/**
 * Convert an image blob to PNG format using Canvas API
 * Required because Gemini API only supports: PNG, JPEG, WebP, HEIC, HEIF
 */
const convertToPng = async (base64Data: string, originalMimeType: string): Promise<{ data: string, mimeType: string }> => {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      const canvas = document.createElement('canvas');
      canvas.width = img.width;
      canvas.height = img.height;
      const ctx = canvas.getContext('2d');
      if (!ctx) {
        reject(new Error('Failed to get canvas context'));
        return;
      }
      ctx.drawImage(img, 0, 0);
      // Convert to PNG data URL
      const pngDataUrl = canvas.toDataURL('image/png');
      const pngBase64 = pngDataUrl.split(',')[1];
      resolve({ data: pngBase64, mimeType: 'image/png' });
    };
    img.onerror = () => reject(new Error(`Failed to load image for conversion from ${originalMimeType}`));
    img.src = `data:${originalMimeType};base64,${base64Data}`;
  });
};

// Gemini API supported image formats
const GEMINI_SUPPORTED_FORMATS = ['image/png', 'image/jpeg', 'image/webp', 'image/heic', 'image/heif'];

const extractImagesFromDocx = async (file: File): Promise<{ inlineData: { data: string, mimeType: string } }[]> => {
  try {
    const arrayBuffer = await file.arrayBuffer();
    const zip = await JSZip.loadAsync(arrayBuffer);
    const images: { inlineData: { data: string, mimeType: string } }[] = [];

    // Filter for image files in the word/media directory
    const imageFiles = Object.keys(zip.files).filter(path => path.startsWith('word/media/'));

    for (const imagePath of imageFiles) {
      const fileData = await zip.file(imagePath)?.async('base64');
      if (fileData) {
        // Determine mime type based on extension
        const ext = imagePath.split('.').pop()?.toLowerCase();
        let mimeType = 'image/jpeg'; // Default
        if (ext === 'png') mimeType = 'image/png';
        else if (ext === 'gif') mimeType = 'image/gif';
        else if (ext === 'webp') mimeType = 'image/webp';
        else if (ext === 'bmp') mimeType = 'image/bmp';
        else if (ext === 'jpg' || ext === 'jpeg') mimeType = 'image/jpeg';

        // Check if format is supported by Gemini, convert if not
        let finalData = fileData;
        let finalMimeType = mimeType;

        if (!GEMINI_SUPPORTED_FORMATS.includes(mimeType)) {
          console.log(`[GeminiService] Converting ${ext} to PNG for Gemini compatibility`);
          try {
            const converted = await convertToPng(fileData, mimeType);
            finalData = converted.data;
            finalMimeType = converted.mimeType;
          } catch (conversionError) {
            console.warn(`[GeminiService] Failed to convert ${imagePath}, skipping:`, conversionError);
            continue; // Skip this image if conversion fails
          }
        }

        images.push({
          inlineData: {
            data: finalData,
            mimeType: finalMimeType
          }
        });
      }
    }
    return images;
  } catch (error) {
    console.warn("Error extracting images from DOCX:", error);
    return [];
  }
}

const extractTextFromXlsx = async (file: File): Promise<string> => {
  const arrayBuffer = await file.arrayBuffer();
  // @ts-ignore
  if (window.XLSX) {
    // @ts-ignore
    const workbook = window.XLSX.read(arrayBuffer, { type: 'array' });
    let text = "";
    // @ts-ignore
    workbook.SheetNames.forEach(sheetName => {
      // @ts-ignore
      const sheet = workbook.Sheets[sheetName];
      // @ts-ignore
      text += window.XLSX.utils.sheet_to_csv(sheet) + "\n";
    });
    return text;
  }
  throw new Error("SheetJS library not loaded for XLSX processing.");
}

const getDeliveryNoteNumber = (fileName: string): string => {
  const match = fileName.match(/^[\d\w_-]+/);
  return match ? match[0] : 'N/A';
}

const schema = {
  type: Type.ARRAY,
  description: "List of invoices found in the document.",
  items: {
    type: Type.OBJECT,
    properties: {
      invoiceNumber: { type: Type.STRING, description: "Invoice number. Prioritize 'Order Number', 'PO Number' or 'Order #' if present." },
      date: { type: Type.STRING, description: "Date strictly as dd/MM/yyyy." },
      businessName: { type: Type.STRING, description: "Store/brand name. Infer from digital logo or header. IGNORE handwritten signatures." },
      customerName: { type: Type.STRING, description: "Customer/Company billed." },
      client: { type: Type.STRING, description: "Client name (may differ from customer)." },
      country: { type: Type.STRING, description: "Origin country ISO 3166-1 alpha-2 (e.g., 'US'). Default 'US' if currency is USD." },
      currency: { type: Type.STRING, description: "Currency code (e.g., 'USD', 'EUR')." },
      total: { type: Type.NUMBER, description: "Total amount in original currency." },
      totalUSD: { type: Type.NUMBER, description: "Total converted to USD." },
      adjustmentAmount: { type: Type.NUMBER, description: "Taxes + Discounts + Shipping - Unit Costs (original currency)." },
      adjustmentAmountUSD: { type: Type.NUMBER, description: "Adjustment amount converted to USD." },
      documentType: { type: Type.STRING, description: "'Invoice' or 'Affidavit'. 'Affidavit' MUST contain oath language." },
      lineItems: {
        type: Type.ARRAY,
        description: "List of items.",
        items: {
          type: Type.OBJECT,
          properties: {
            item: { type: Type.STRING, description: "Generic category in SPANISH (e.g., 'ZAPATILLAS'). 1-2 words." },
            brand: { type: Type.STRING, description: "Brand name." },
            model: { type: Type.STRING, description: "Product details/design." },
            pairs: { type: Type.STRING, description: "'2U' if pair (shoes, gloves), else 'U'." },
            quantity: { type: Type.INTEGER, description: "Quantity." },
            unitPrice: { type: Type.NUMBER, description: "Unit price (original currency)." },
            unitPriceUSD: { type: Type.NUMBER, description: "Unit price (USD)." }
          },
          required: ["item", "quantity", "unitPrice", "unitPriceUSD", "pairs"]
        }
      }
    },
    required: ["invoiceNumber", "date", "total", "totalUSD", "documentType", "lineItems", "currency"]
  }
};

const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

export const extractInvoiceData = async (file: File, retries = 3): Promise<InvoiceData[]> => {
  const deliveryNoteNumber = getDeliveryNoteNumber(file.name);

  // Enhanced prompt for complete extraction with multi-invoice support
  // Includes special handling for image-based item descriptions and grouped items
  const prompt = `
    Analyze this document COMPLETELY and extract ALL information into a JSON LIST.
    Context: deliveryNoteNumber=${deliveryNoteNumber}.

    ===== CRITICAL: VISUAL ITEM RECOGNITION (IMAGE-BASED INVOICES) =====
    
    **IMPORTANT: This invoice may use IMAGES instead of text to describe items.**
    
    - **Images of PEOPLE (adults, children, babies) WEARING CLOTHES**:
      * These represent CLOTHING ITEMS. Describe what you see being worn.
      * Examples: VESTIDO (dress), CONJUNTO (outfit/set), POLO (polo shirt), PANTALÓN (pants), 
        PIJAMA (pajamas), CASACA (jacket), SUDADERA (sweatshirt), BODY (baby bodysuit), etc.
    
    - **Images of CLOTHING items directly (standalone)**:
      * Describe the garment: VESTIDO DE NIÑA (girl's dress), CASACA (jacket), 
        ROPA DE BEBÉ (baby clothes), SUDADERA (sweatshirt), PIJAMA (pajamas), etc.
    
    - **For the 'item' field**: Use SPANISH generic category based on what you SEE in the image.
      * Person wearing a dress → "VESTIDO"
      * Baby in an outfit → "CONJUNTO DE BEBÉ" or "ROPA DE BEBÉ"
      * Standalone jacket image → "CASACA"
    
    ===== CRITICAL: GROUP-BASED ROW EXTRACTION & QUANTITY =====
    
    **QUANTITY EXTRACTION - PRIORITY ORDER (MOST IMPORTANT):**
    1. **FIRST**: Look for EXPLICIT TEXT stating the quantity (e.g., "8 artículos", "6 items", "Qty: 5")
       - If the invoice EXPLICITLY SAYS the number, USE THAT NUMBER. Do NOT guess or count images.
    2. **SECOND**: If no explicit text, count images AND add "+X" abbreviations:
       - Example: 3 visible images + "+3" notation = 6 items total
       - Example: 5 images + "+2" = 7 items total
    3. **NEVER** count fewer items than what is explicitly stated in the invoice.
    
    **UNDERSTAND THE INVOICE STRUCTURE:**
    - Items are organized in VISUAL GROUPS (a row/section of images + quantity indicator)
    - **EACH GROUP = ONE ROW in your output (one lineItem object)**
    - **The QUANTITY = what the invoice EXPLICITLY STATES, or images + "+X" if no text**
    
    **ABBREVIATION NOTATION - CRITICAL:**
    - "+3", "+2", "+5" etc. means ADDITIONAL items not fully displayed
    - These are PART OF THE SAME GROUP, add them to the visible count
    - Example: You see 3 product images and a "+3" badge → quantity = 6
    - Example: 4 images shown + "+4" → quantity = 8
    
    **EXAMPLE:**
    If the invoice shows:
    - Group 1: Text says "8 artículos" with some images + "+3" → quantity: 8 (USE THE TEXT!)
    - Group 2: 1 image, no text → quantity: 1
    - Group 3: 3 images + "+3" shown, no explicit text → quantity: 6 (3 + 3)
    - Group 4: Text "6 piezas" → quantity: 6
    **Result: 4 lineItems with quantities 8, 1, 6, 6**
    
    ===== CRITICAL: VERIFY ALL GROUPS ARE EXTRACTED =====
    
    **LOOK FOR PART/PAGE INDICATORS:**
    - The invoice may show indicators like: "Parte 1 of 5", "Part 2 of 5", "1/5", "2 de 5", etc.
    - These tell you the TOTAL NUMBER of item groups in the invoice.
    - **If it says "Parte X of 5", there are 5 groups total - you MUST extract ALL 5.**
    
    **GROUPS MAY SPAN MULTIPLE PAGES:**
    - A single group might be split across two pages (e.g., images on page 1, continuation on page 2)
    - Scan ALL pages carefully to find every group
    - Do NOT miss groups that appear at page breaks or between pages
    
    **VERIFICATION STEP:**
    - If the invoice says "Parte 3 of 5", verify you have extracted exactly 5 lineItems
    - Count your extracted groups and compare with the indicator
    - If you have fewer groups than indicated, RE-SCAN the document
    
    ===== CRITICAL: PRICE DISTRIBUTION =====
    
    **When individual prices are NOT shown for each group:**
    1. Find the GRAND TOTAL of the invoice.
    2. Count the TOTAL number of individual items across ALL groups.
    3. Calculate the ROW TOTAL proportionally: unitPrice = (Row Quantity / Total Item Count) × Grand Total
    4. This means unitPrice represents the TOTAL VALUE for that row/group, NOT per-item price.
    
    **EXAMPLE:**
    - Total invoice: $150 USD
    - Groups: 6 items, 1 item, 1 item, 6 items, 1 item = 15 total items
    - Row 1 (6 items): unitPrice = (6/15) × 150 = $60
    - Row 2 (1 item): unitPrice = (1/15) × 150 = $10
    - Row 3 (1 item): unitPrice = (1/15) × 150 = $10
    - Row 4 (6 items): unitPrice = (6/15) × 150 = $60
    - Row 5 (1 item): unitPrice = (1/15) × 150 = $10
    - **Total: 60 + 10 + 10 + 60 + 10 = $150 ✓**
    
    ===== MULTIPLE INVOICES DETECTION =====
    
    **A single document may contain MULTIPLE invoices or receipts.**
    - Scan ALL pages of the document.
    - Look for indicators of separate invoices:
      * Different invoice numbers
      * Different dates
      * Different business names/sellers
      * Clear visual separations (new header, new page)
      * Phrases like "Invoice 1 of 2", "Page 1", separate order confirmations
    - The first page might be an ID document (DNI) or cover - skip to find actual invoices.
    - Extract EACH invoice as a SEPARATE object in the returned array.
    - If a PDF/image contains 3 invoices, return an array with 3 objects.

    ===== DOCUMENT TYPE CLASSIFICATION =====
    
    - **Affidavit (Declaración Jurada)**: ONLY if contains oath phrases:
      * "DECLARACIÓN JURADA"
      * "Bajo juramento"
      * "Declaro bajo juramento"
      * "Juro que..."
      * "Afirmo bajo juramento"
    - **Invoice**: All other commercial documents (receipts, orders, boletas).

    ===== BUSINESS NAME EXTRACTION =====
    
    - Extract from LOGO or HEADER (digital, clean design).
    - **NEVER** use handwritten signatures as business name.
    - Infer from email domain (@store.com) or "Sold by: X" if no logo.

    ===== LINE ITEM DETAILS =====
    
    For EACH GROUP of items (each row) extract:
    - **item**: SPANISH generic category based on visual content (VESTIDO, CONJUNTO, POLO, CASACA, PIJAMA, ROPA DE BEBÉ, etc.)
    - **brand**: Brand name if visible, otherwise leave empty or infer from logo
    - **model**: Specific details if visible (color, pattern, style)
    - **pairs**: '2U' for shoes/gloves/socks, 'U' for clothing items
    - **quantity**: Number of items IN THIS GROUP (count the images/items)
    - **unitPrice**: Price per SINGLE item (calculated as Total / Total Items if not explicit)
    - **unitPriceUSD**: Unit price converted to USD

    ===== FINANCIAL FIELDS =====
    
    - **total**: Grand total in original currency
    - **totalUSD**: Grand total converted to USD
    - **currency**: Currency code (USD, EUR, PEN, etc.)
    - **country**: ISO 3166-1 alpha-2 code. DEFAULT to 'US' if not found or if USD.
    - **adjustmentAmount**: ONLY taxes (VAT/IGV), shipping, or discounts. NOT subtotal. Return 0 if none.

    ===== DATE FORMAT =====
    
    - Format: dd/MM/yyyy (e.g., 25/12/2024)
    - Parse from "Date:", "Fecha:", "Order Date:", etc.

    ===== FINAL CHECK =====
    
    Before returning, verify:
    1. Did you identify ALL visual groups of items?
    2. Did you count items within each group for the quantity?
    3. Did you describe items in SPANISH based on what you SEE in images?
    4. Did you calculate unitPrice = Total / Total Items if prices weren't explicit?
    5. Did you check ALL pages for multiple invoices?
    6. Are all required fields populated?
    
    If a field cannot be found, INFER from context before returning null.
    `;


  try {
    let contentParts: any[] = [];
    const fileType = file.name.toLowerCase().split('.').pop();

    if (fileType === 'docx' || fileType === 'doc') {
      const text = await extractTextFromDocx(file);
      contentParts.push({ text: text });

      // Extract images from DOCX
      const images = await extractImagesFromDocx(file);
      if (images.length > 0) {
        contentParts.push(...images);
      }

    } else if (fileType === 'xlsx' || fileType === 'xls') {
      const text = await extractTextFromXlsx(file);
      contentParts.push({ text: text });
    } else {
      // Image or PDF
      contentParts.push(await fileToGenerativePart(file));
    }

    const contents = { parts: [{ text: prompt }, ...contentParts] };

    const response = await ai.models.generateContent({
      model: "gemini-2.5-flash",
      contents: contents,
      config: {
        responseMimeType: "application/json",
        responseSchema: schema as any
      },
    });

    const jsonString = response.text.trim();
    const dataList = JSON.parse(jsonString) as ExtractedData[];

    // Map each extracted invoice to the InvoiceData structure
    return dataList.map(data => ({
      fileName: file.name,
      deliveryNoteNumber,
      status: 'success',
      data: data
    }));

  } catch (error: any) {
    const errorMsg = typeof error?.message === 'string' ? error.message : String(error);
    const isRetryable =
      error.status === 503 || error.code === 503 || errorMsg.includes('503') ||
      error.status === 429 || error.code === 429 || errorMsg.includes('429') ||
      errorMsg.includes('UNAVAILABLE') ||
      errorMsg.includes('RESOURCE_EXHAUSTED') ||
      errorMsg.includes('overloaded') ||
      errorMsg.includes('high demand') ||
      errorMsg.includes('rate limit');

    if (retries > 0 && isRetryable) {
      const backoffMs = Math.min(2000 * Math.pow(2, 3 - retries), 16000);
      console.warn(`[GeminiService] Retrying ${file.name} (${error.status || error.code || 'transient'}). Waiting ${backoffMs}ms. Attempts left: ${retries}`);
      await delay(backoffMs);
      return extractInvoiceData(file, retries - 1);
    }

    // Tag retryable errors so the queue knows to keep trying
    if (isRetryable) {
      const retryableError = new Error(errorMsg);
      (retryableError as any).retryable = true;
      throw retryableError;
    }

    console.error(`Error processing file ${file.name}:`, error);
    const errorMessage = error instanceof Error ? error.message : "An unknown error occurred with the AI model.";
    return [{
      fileName: file.name,
      deliveryNoteNumber,
      status: 'error',
      error: errorMessage
    }];
  }
}
