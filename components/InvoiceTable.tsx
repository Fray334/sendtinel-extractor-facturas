
import React from 'react';
import type { FlatInvoiceData } from '../types';

interface InvoiceTableProps {
    data: FlatInvoiceData[];
}

const EXPORT_COLUMNS: { header: string; key: keyof FlatInvoiceData }[] = [
    { header: 'File Name',        key: 'fileName' },
    { header: 'Delivery Note',    key: 'deliveryNoteNumber' },
    { header: 'Doc Type',         key: 'documentType' },
    { header: 'Invoice #',        key: 'invoiceNumber' },
    { header: 'Date',             key: 'date' },
    { header: 'Business Name',    key: 'businessName' },
    { header: 'Customer Name',    key: 'customerName' },
    { header: 'Client',           key: 'client' },
    { header: 'Country',          key: 'country' },
    { header: 'Currency',         key: 'currency' },
    { header: 'Item (ES)',        key: 'item' },
    { header: 'Brand (ES)',       key: 'brand' },
    { header: 'Model (ES)',       key: 'model' },
    { header: 'Pairs',            key: 'pairs' },
    { header: 'Qty',              key: 'quantity' },
    { header: 'Unit Price',       key: 'unitPrice' },
    { header: 'Unit Price ($)',   key: 'unitPriceUSD' },
    { header: 'Adj. Amount',      key: 'adjustmentAmount' },
    { header: 'Adj. Amount ($)',  key: 'adjustmentAmountUSD' },
    { header: 'Total',            key: 'total' },
    { header: 'Total ($)',        key: 'totalUSD' },
];

const ExportButton: React.FC<{ data: FlatInvoiceData[] }> = ({ data }) => {
    const handleExport = () => {
        if (window.XLSX) {
            const now = new Date();
            const timestamp = now.toISOString()
                .replace(/[:.]/g, '-')
                .slice(0, 19);

            const aoa: (string | number)[][] = [
                EXPORT_COLUMNS.map(c => c.header),
                ...data.map(row => EXPORT_COLUMNS.map(c => row[c.key] as string | number)),
            ];

            const worksheet = window.XLSX.utils.aoa_to_sheet(aoa);
            const workbook = window.XLSX.utils.book_new();
            window.XLSX.utils.book_append_sheet(workbook, worksheet, "Invoices");
            window.XLSX.writeFile(workbook, `InvoiceData_${timestamp}.xlsx`);
        } else {
            alert("Excel export library is not available.");
        }
    };

    return (
        <button
            onClick={handleExport}
            className="px-4 py-2 bg-green-600 text-white font-semibold rounded-lg shadow-md hover:bg-green-700 disabled:bg-gray-400 transition-all duration-300 focus:outline-none focus:ring-2 focus:ring-green-500 focus:ring-offset-2 dark:focus:ring-offset-gray-800 flex items-center space-x-2"
        >
            <svg xmlns="http://www.w3.org/2000/svg" className="h-5 w-5" viewBox="0 0 20 20" fill="currentColor">
                <path fillRule="evenodd" d="M3 17a1 1 0 011-1h12a1 1 0 110 2H4a1 1 0 01-1-1zM6.293 6.707a1 1 0 010-1.414l3-3a1 1 0 011.414 0l3 3a1 1 0 01-1.414 1.414L11 5.414V13a1 1 0 11-2 0V5.414L7.707 6.707a1 1 0 01-1.414 0z" clipRule="evenodd" />
            </svg>
            <span>Export to Excel</span>
        </button>
    );
};


export const InvoiceTable: React.FC<InvoiceTableProps> = ({ data }) => {
    const headers = EXPORT_COLUMNS.map(c => c.header);

    return (
        <div className="bg-white dark:bg-gray-800 rounded-2xl shadow-lg p-4 sm:p-6 overflow-hidden">
            <div className="flex flex-col sm:flex-row justify-between items-center mb-4 gap-4">
                <h2 className="text-xl font-bold text-gray-800 dark:text-white">Extracted Invoice Data</h2>
                <ExportButton data={data} />
            </div>
            <div className="overflow-x-auto">
                <table className="min-w-full divide-y divide-gray-200 dark:divide-gray-700">
                    <thead className="bg-gray-50 dark:bg-gray-700">
                        <tr>
                            {headers.map(header => (
                                <th key={header} scope="col" className="px-6 py-3 text-left text-xs font-medium text-gray-500 dark:text-gray-300 uppercase tracking-wider whitespace-nowrap">
                                    {header}
                                </th>
                            ))}
                        </tr>
                    </thead>
                    <tbody className="bg-white dark:bg-gray-800 divide-y divide-gray-200 dark:divide-gray-700">
                        {data.map((row, index) => (
                            <tr key={index} className="hover:bg-gray-50 dark:hover:bg-gray-700/50 transition-colors">
                                <td className="px-6 py-4 whitespace-nowrap text-sm font-medium text-gray-900 dark:text-white">{row.fileName}</td>
                                <td className="px-6 py-4 whitespace-nowrap text-sm text-gray-500 dark:text-gray-300">{row.deliveryNoteNumber}</td>
                                <td className="px-6 py-4 whitespace-nowrap text-sm text-gray-500 dark:text-gray-300">
                                    <span className={`px-2 inline-flex text-xs leading-5 font-semibold rounded-full ${row.documentType === 'Invoice' ? 'bg-blue-100 text-blue-800 dark:bg-blue-900 dark:text-blue-200' : row.documentType === 'Affidavit' ? 'bg-purple-100 text-purple-800 dark:bg-purple-900 dark:text-purple-200' : 'bg-yellow-100 text-yellow-800 dark:bg-yellow-900 dark:text-yellow-200'}`}>
                                        {row.documentType}
                                    </span>
                                </td>
                                <td className="px-6 py-4 whitespace-nowrap text-sm text-gray-500 dark:text-gray-300">{row.invoiceNumber}</td>
                                <td className="px-6 py-4 whitespace-nowrap text-sm text-gray-500 dark:text-gray-300">{row.date}</td>
                                <td className="px-6 py-4 whitespace-nowrap text-sm text-gray-500 dark:text-gray-300">{row.businessName}</td>
                                <td className="px-6 py-4 whitespace-nowrap text-sm text-gray-500 dark:text-gray-300">{row.customerName}</td>
                                <td className="px-6 py-4 whitespace-nowrap text-sm text-gray-500 dark:text-gray-300">{row.client}</td>
                                <td className="px-6 py-4 whitespace-nowrap text-sm text-gray-500 dark:text-gray-300 font-bold">{row.country}</td>
                                <td className="px-6 py-4 whitespace-nowrap text-sm text-gray-500 dark:text-gray-300">{row.currency}</td>
                                <td className="px-6 py-4 whitespace-nowrap text-sm text-gray-500 dark:text-gray-300">{row.item}</td>
                                <td className="px-6 py-4 whitespace-nowrap text-sm text-gray-500 dark:text-gray-300">{row.brand}</td>
                                <td className="px-6 py-4 whitespace-nowrap text-sm text-gray-500 dark:text-gray-300">{row.model}</td>
                                <td className="px-6 py-4 whitespace-nowrap text-sm text-gray-500 dark:text-gray-300">{row.pairs}</td>
                                <td className="px-6 py-4 whitespace-nowrap text-sm text-gray-500 dark:text-gray-300">{row.quantity}</td>
                                <td className="px-6 py-4 whitespace-nowrap text-sm text-gray-500 dark:text-gray-300">{row.unitPrice.toFixed(2)}</td>
                                <td className="px-6 py-4 whitespace-nowrap text-sm text-green-600 dark:text-green-400 font-medium">{row.unitPriceUSD.toFixed(2)}</td>
                                <td className="px-6 py-4 whitespace-nowrap text-sm text-gray-500 dark:text-gray-300">{row.adjustmentAmount.toFixed(2)}</td>
                                <td className="px-6 py-4 whitespace-nowrap text-sm text-green-600 dark:text-green-400 font-medium">{row.adjustmentAmountUSD.toFixed(2)}</td>
                                <td className="px-6 py-4 whitespace-nowrap text-sm text-gray-500 dark:text-gray-300">{row.total.toFixed(2)}</td>
                                <td className="px-6 py-4 whitespace-nowrap text-sm text-green-700 dark:text-green-300 font-bold">{row.totalUSD.toFixed(2)}</td>
                            </tr>
                        ))}
                    </tbody>
                </table>
            </div>
        </div>
    );
};
