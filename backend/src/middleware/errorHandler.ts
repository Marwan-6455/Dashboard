import { Request, Response, NextFunction } from 'express';

function resolveStatusCode(err: any): number {
  for (const candidate of [err?.statusCode, err?.status]) {
    if (Number.isInteger(candidate) && candidate >= 400 && candidate <= 599) {
      return candidate;
    }
  }
  return 500;
}

export function errorHandler(err: any, req: Request, res: Response, next: NextFunction): void {
  if (res.headersSent) {
    next(err);
    return;
  }

  const isJsonSyntaxError = err instanceof SyntaxError && (err as any).type === 'entity.parse.failed';
  const isUploadError = err?.name === 'MulterError';
  const statusCode = isJsonSyntaxError || isUploadError ? 400 : resolveStatusCode(err);

  let message: string;
  if (statusCode >= 500) {
    message = 'Internal server error.';
  } else if (isJsonSyntaxError) {
    message = 'Invalid JSON body.';
  } else {
    message = err?.message || 'Request failed.';
  }

  // Log the method, path, name and message only. Never log headers, cookies,
  // request bodies or tokens.
  console.error(
    `[Error Handler] ${req.method} ${req.path} ${err?.name || 'Error'}: ${err?.message || 'Unknown error'}`
  );

  res.status(statusCode).json({ error: message });
}
