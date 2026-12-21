#!/usr/bin/env python3
"""Extract text from a PDF resume for the local resume knowledge base."""
from pathlib import Path
import sys


def extract_with_pdfplumber(pdf_path: Path) -> str:
    import pdfplumber
    pages = []
    with pdfplumber.open(str(pdf_path)) as pdf:
        for index, page in enumerate(pdf.pages, start=1):
            text = page.extract_text() or ""
            if text.strip():
                pages.append(f"[第 {index} 页]\n{text}")
    return "\n\n".join(pages)


def extract_with_pypdf(pdf_path: Path) -> str:
    from pypdf import PdfReader
    pages = []
    for index, page in enumerate(PdfReader(str(pdf_path)).pages, start=1):
        text = page.extract_text() or ""
        if text.strip():
            pages.append(f"[第 {index} 页]\n{text}")
    return "\n\n".join(pages)


def main() -> int:
    if hasattr(sys.stdout, 'reconfigure'):
        sys.stdout.reconfigure(encoding='utf-8')
    if len(sys.argv) != 2:
        print("用法: python extract_resume_pdf.py <resume.pdf>", file=sys.stderr)
        return 2
    pdf_path = Path(sys.argv[1]).expanduser().resolve()
    if not pdf_path.exists():
        print(f"找不到 PDF: {pdf_path}", file=sys.stderr)
        return 2
    try:
        text = extract_with_pdfplumber(pdf_path)
    except Exception as first_error:
        try:
            text = extract_with_pypdf(pdf_path)
        except Exception as second_error:
            print(f"PDF 解析失败: {first_error}; 备用解析器失败: {second_error}", file=sys.stderr)
            return 1
    if not text.strip():
        print("PDF 没有可提取的文本，可能是扫描图片，需要 OCR", file=sys.stderr)
        return 1
    sys.stdout.write(text)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

