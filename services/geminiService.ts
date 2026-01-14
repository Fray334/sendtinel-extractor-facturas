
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
  const prompt = `
    Analyze this document COMPLETELY and extract ALL information into a JSON LIST.
    Context: deliveryNoteNumber=${deliveryNoteNumber}.

    ===== CRITICAL: COMPLETE LINE ITEM EXTRACTION =====
    
    **YOU MUST EXTRACT EVERY SINGLE LINE ITEM FROM THE INVOICE.**
    - Count ALL products listed in the document.
    - If the invoice lists 10 items, you MUST return 10 line items.
    - If an item appears multiple times with different sizes/colors, extract EACH as a separate line item.
    - Look for items in tables, lists, or any structured format.
    - DO NOT summarize or group items. Extract EACH individual item separately.
    - If you see "1x Nike Air Max, 2x Adidas Stan Smith", that's 2 line items, not 1.
    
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
    
    For EACH line item extract:
    - **item**: SPANISH generic category (ZAPATILLAS, CAMISA, PANTALÓN, BOLSO, RELOJ, etc.)
    - **brand**: Brand name (Nike, Adidas, Gucci, etc.)
    - **model**: Specific model/variant/color/size info
    - **pairs**: '2U' for shoes/gloves/socks, 'U' for single items
    - **quantity**: Exact quantity
    - **unitPrice**: Price per unit in original currency
    - **unitPriceUSD**: Price per unit converted to USD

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
    1. Did you extract ALL line items? Count them.
    2. Did you check ALL pages for multiple invoices?
    3. Are all required fields populated?
    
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
      model: "gemini-2.5-flash", // Reverting to the only working model version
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
    // Retry logic for 503 Service Unavailable
    if (retries > 0 && (error.message?.includes('503') || error.status === 503 || error.code === 503)) {
      console.warn(`Retrying ${file.name} due to 503 error. Attempts left: ${retries}`);
      await delay(2000 * (4 - retries)); // Exponential backoff: 2s, 4s, 6s
      return extractInvoiceData(file, retries - 1);
    }

    console.error(`Error processing file ${file.name}:`, error);
    const errorMessage = error instanceof Error ? error.message : "An unknown error occurred with the AI model.";
    // Return a single error entry for the file
    return [{
      fileName: file.name,
      deliveryNoteNumber,
      status: 'error',
      error: errorMessage
    }];
  }
}
