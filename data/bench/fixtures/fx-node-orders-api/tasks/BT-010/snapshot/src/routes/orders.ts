import { error, json } from '../http.ts';
import type { Route } from '../router.ts';
import type { OrdersRepository } from '../modules/orders/orders.repository.ts';

export function orderRoutes(orders: OrdersRepository): Route[] {
  return [
    {
      method: 'GET',
      pattern: /^\/v1\/orders\/([\w-]+)$/,
      handler: ({ tenant, params }) => {
        const o = orders.findById(tenant, params[0]);
        return o ? json(200, o) : error(404, 'not_found');
      },
    },
  ];
}
