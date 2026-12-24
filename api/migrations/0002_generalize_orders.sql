-- Generalize paid orders so each order is tied to its Gumroad product.
-- Run once in the digital-treasures-db D1 console before deploying the generalized API.
ALTER TABLE orders ADD COLUMN product_id TEXT;

-- Preserve the existing My Planner pilot orders.
UPDATE orders
SET product_id = 'C-lYYbH0VxbGVykPvWFdqQ=='
WHERE product_id IS NULL
  AND product_name LIKE 'My Planner%';

CREATE INDEX IF NOT EXISTS idx_orders_product_id ON orders(product_id);
