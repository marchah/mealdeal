import { describe, expect, it } from 'vitest';
import { parseSettings } from './settings';

describe('parseSettings', () => {
  it('accepts a five-digit USER_LOCATION ZIP', () => {
    expect(parseSettings({ USER_LOCATION: '02139' }).USER_LOCATION).toBe('02139');
  });

  it('leaves USER_LOCATION unset when it is missing', () => {
    expect(parseSettings({}).USER_LOCATION).toBeNull();
  });

  it('validates an HTTP(S) geocoder endpoint and identifying user agent', () => {
    const settings = parseSettings({
      GEOCODER_BASE_URL: 'https://geocoder.example.test/nominatim',
      GEOCODER_USER_AGENT: 'MealDeal test operator',
    });

    expect(settings.GEOCODER_BASE_URL).toBe('https://geocoder.example.test/nominatim');
    expect(settings.GEOCODER_USER_AGENT).toBe('MealDeal test operator');
    expect(
      parseSettings({ GEOCODER_BASE_URL: 'http://localhost:8080/nominatim' }).GEOCODER_BASE_URL,
    ).toBe('http://localhost:8080/nominatim');
    expect(() => parseSettings({ GEOCODER_BASE_URL: 'ftp://geocoder.example.test' })).toThrow(
      'GEOCODER_BASE_URL must use HTTP or HTTPS',
    );
  });

  it('parses OPENAI_EXTRA_BODY as a JSON object, and treats empty as unset', () => {
    expect(
      parseSettings({ OPENAI_EXTRA_BODY: '{"provider":"openai-codex"}' }).OPENAI_EXTRA_BODY,
    ).toEqual({ provider: 'openai-codex' });
    expect(parseSettings({ OPENAI_EXTRA_BODY: '' }).OPENAI_EXTRA_BODY).toBeNull();
    expect(parseSettings({}).OPENAI_EXTRA_BODY).toBeNull();
    for (const bad of ['[1]', 'null', 'not json']) {
      expect(() => parseSettings({ OPENAI_EXTRA_BODY: bad })).toThrow('must be a JSON object');
    }
  });

  it('treats Docker Compose’s empty USER_LOCATION value as unset', () => {
    expect(parseSettings({ USER_LOCATION: '' }).USER_LOCATION).toBeNull();
  });

  it('rejects an invalid USER_LOCATION ZIP', () => {
    expect(() => parseSettings({ USER_LOCATION: '0213' })).toThrow(
      'USER_LOCATION must be a five-digit US ZIP code',
    );
  });

  it('keeps receipt photos under ./data/receipts unless told otherwise', () => {
    expect(parseSettings({}).RECEIPTS_DIR).toBe('./data/receipts');
    // Docker Compose substitutes an empty string for an unset variable; that means "unset".
    expect(parseSettings({ RECEIPTS_DIR: '' }).RECEIPTS_DIR).toBe('./data/receipts');
    expect(parseSettings({ RECEIPTS_DIR: '/data/receipts' }).RECEIPTS_DIR).toBe('/data/receipts');
  });

  it('leaves receipt import off until an OCR service is configured', () => {
    expect(parseSettings({}).OCR_BASE_URL).toBeNull();
    // Docker Compose substitutes an empty string for an unset variable; that means "unset".
    expect(parseSettings({ OCR_BASE_URL: '' }).OCR_BASE_URL).toBeNull();
    expect(parseSettings({ OCR_BASE_URL: 'http://192.0.2.10:8866' }).OCR_BASE_URL).toBe(
      'http://192.0.2.10:8866',
    );
    expect(parseSettings({ OCR_BASE_URL: 'https://ocr.example.test/' }).OCR_BASE_URL).toBe(
      'https://ocr.example.test/',
    );
  });

  it('rejects an OCR_BASE_URL that is not an HTTP(S) URL', () => {
    expect(() => parseSettings({ OCR_BASE_URL: 'ftp://ocr.example.test' })).toThrow(
      'OCR_BASE_URL must use HTTP or HTTPS',
    );
    expect(() => parseSettings({ OCR_BASE_URL: 'ocr.example.test:8866' })).toThrow();
  });

  it('gives each photo five minutes of OCR unless told otherwise', () => {
    expect(parseSettings({}).OCR_TIMEOUT_SECONDS).toBe(300);
    expect(parseSettings({ OCR_TIMEOUT_SECONDS: '' }).OCR_TIMEOUT_SECONDS).toBe(300);
    expect(parseSettings({ OCR_TIMEOUT_SECONDS: '600' }).OCR_TIMEOUT_SECONDS).toBe(600);
  });

  it('rejects an OCR timeout that is not a positive number of seconds', () => {
    expect(() => parseSettings({ OCR_TIMEOUT_SECONDS: '0' })).toThrow();
    expect(() => parseSettings({ OCR_TIMEOUT_SECONDS: '-30' })).toThrow();
    expect(() => parseSettings({ OCR_TIMEOUT_SECONDS: 'five minutes' })).toThrow();
  });

  it('pauses coupon newsletter ingestion unless it is explicitly enabled', () => {
    expect(parseSettings({}).COUPON_INGEST_ENABLED).toBe(false);
    expect(parseSettings({ COUPON_INGEST_ENABLED: 'false' }).COUPON_INGEST_ENABLED).toBe(false);
    expect(parseSettings({ COUPON_INGEST_ENABLED: 'true' }).COUPON_INGEST_ENABLED).toBe(true);
    // Docker Compose substitutes an empty string for an unset variable; that means "unset".
    expect(parseSettings({ COUPON_INGEST_ENABLED: '' }).COUPON_INGEST_ENABLED).toBe(false);
  });

  it('rejects a COUPON_INGEST_ENABLED value that is neither true nor false', () => {
    // Truthy-ish spellings must fail loudly: silently treating `1` as false would leave an
    // operator who meant to enable ingestion staring at a pipeline that never runs.
    expect(() => parseSettings({ COUPON_INGEST_ENABLED: '1' })).toThrow();
    expect(() => parseSettings({ COUPON_INGEST_ENABLED: 'TRUE' })).toThrow();
    expect(() => parseSettings({ COUPON_INGEST_ENABLED: 'yes' })).toThrow();
  });

  it('requires a local directory for the folder email source', () => {
    expect(() => parseSettings({ INGEST_SOURCE: 'folder' })).toThrow(
      'INGEST_LOCAL_DIR is required when INGEST_SOURCE=folder',
    );
  });

  it('accepts the folder email source with its required directory', () => {
    const settings = parseSettings({ INGEST_SOURCE: 'folder', INGEST_LOCAL_DIR: './ingest-input' });

    expect(settings.INGEST_SOURCE).toBe('folder');
    expect(settings.INGEST_LOCAL_DIR).toBe('./ingest-input');
    expect(settings.IMAP).toBeNull();
  });

  it('allows an archive only in IMAP mode', () => {
    expect(parseSettings({ INGEST_ARCHIVE_DIR: './ingest-archive' }).INGEST_ARCHIVE_DIR).toBe(
      './ingest-archive',
    );
    expect(() =>
      parseSettings({
        INGEST_SOURCE: 'folder',
        INGEST_LOCAL_DIR: './ingest-input',
        INGEST_ARCHIVE_DIR: './ingest-archive',
      }),
    ).toThrow('INGEST_ARCHIVE_DIR is only supported when INGEST_SOURCE=imap');
  });

  it('leaves the short-body guard disabled unless a positive length is configured', () => {
    expect(parseSettings({}).INGEST_MIN_BODY_LENGTH).toBe(0);
    expect(parseSettings({ INGEST_MIN_BODY_LENGTH: '' }).INGEST_MIN_BODY_LENGTH).toBe(0);
    expect(parseSettings({ INGEST_MIN_BODY_LENGTH: '300' }).INGEST_MIN_BODY_LENGTH).toBe(300);
  });

  it('rejects a negative or fractional short-body threshold', () => {
    expect(() => parseSettings({ INGEST_MIN_BODY_LENGTH: '-1' })).toThrow();
    expect(() => parseSettings({ INGEST_MIN_BODY_LENGTH: '1.5' })).toThrow();
  });
});
