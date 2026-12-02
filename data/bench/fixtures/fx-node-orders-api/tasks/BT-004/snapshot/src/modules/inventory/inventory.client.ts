/** Remote inventory service (stubbed): reserving stock is an async network round trip. */
export async function reserveStock(_tenantId: string, _customerId: string, _totalCents: number): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, 5));
}
