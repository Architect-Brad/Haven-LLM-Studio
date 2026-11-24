declare module 'swagger-ui-express' {
  import type { RequestHandler } from 'express';

  export const serve: RequestHandler[];
  export function setup(spec: unknown, options?: Record<string, unknown>): RequestHandler;
  export function generateHTML(spec: unknown, options?: Record<string, unknown>): string;
}
