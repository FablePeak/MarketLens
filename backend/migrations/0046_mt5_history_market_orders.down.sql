-- The worker reads these orders again from MT5.
DELETE FROM execution_mt5_vm_history_orders WHERE price_open = 0;

ALTER TABLE execution_mt5_vm_history_orders
  DROP CONSTRAINT IF EXISTS execution_mt5_vm_history_orders_price_open_check,
  ADD CONSTRAINT execution_mt5_vm_history_orders_price_open_check CHECK (price_open > 0);
