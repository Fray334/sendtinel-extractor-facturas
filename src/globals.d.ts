interface MammothResult {
  value: string;
  messages: unknown[];
}

interface MammothLib {
  extractRawText(options: { arrayBuffer: ArrayBuffer }): Promise<MammothResult>;
}

interface XLSXUtils {
  sheet_to_csv(sheet: unknown): string;
  json_to_sheet(data: unknown[]): unknown;
  book_new(): unknown;
  book_append_sheet(workbook: unknown, sheet: unknown, name: string): void;
}

interface XLSXStatic {
  read(data: ArrayBuffer, opts: { type: string }): {
    SheetNames: string[];
    Sheets: Record<string, unknown>;
  };
  utils: XLSXUtils;
  writeFile(workbook: unknown, filename: string): void;
}

interface Window {
  mammoth?: MammothLib;
  XLSX?: XLSXStatic;
}
