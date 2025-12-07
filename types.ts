
export interface LineItem {
  item: string;
  brand?: string;
  model?: string;
  quantity: number;
  unitPrice: number;
  unitPriceUSD: number;
  pairs: '2U' | 'U';
}

export interface ExtractedData {
  date: string;
  invoiceNumber: string;
  businessName?: string;
  customerName?: string;
  client?: string;
  total: number;
  totalUSD: number;
  adjustmentAmount?: number;
  adjustmentAmountUSD?: number;
  country?: string;
  currency: string;
  documentType: 'Invoice' | 'Affidavit' | string;
  lineItems: LineItem[];
}

export interface InvoiceData {
  fileName: string;
  deliveryNoteNumber: string;
  status: 'success' | 'error';
  data?: ExtractedData;
  error?: string;
  fromCache?: boolean;
}

export interface FlatInvoiceData {
  fileName: string;
  deliveryNoteNumber: string;
  documentType: string;
  invoiceNumber: string;
  date: string;
  businessName: string;
  customerName: string;
  client: string;
  country: string;
  currency: string;
  item: string;
  brand: string;
  model: string;
  pairs: string;
  quantity: number;
  unitPrice: number;
  unitPriceUSD: number;
  adjustmentAmount: number;
  adjustmentAmountUSD: number;
  total: number;
  totalUSD: number;
  fromCache?: boolean;
}
