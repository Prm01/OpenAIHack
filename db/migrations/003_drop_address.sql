-- What the map cannot say: flat, floor, landmark. Written by the customer for the rider.
ALTER TABLE orders ADD COLUMN drop_address text CHECK (length(drop_address) <= 200);
