/** Mirrors next/navigation: throw from a page to render the 404 page. */
export class NotFoundError extends Error {}

export function notFound(): never {
  throw new NotFoundError('not found');
}
