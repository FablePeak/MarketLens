-- MT5 writes 0 as the price of a market order that named none. The history of
-- an account with such an order was refused, and its login with it.
ALTER TABLE execution_mt5_vm_history_orders
  DROP CONSTRAINT IF EXISTS execution_mt5_vm_history_orders_price_open_check,
  ADD CONSTRAINT execution_mt5_vm_history_orders_price_open_check CHECK (price_open >= 0);
