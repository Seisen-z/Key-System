begin;
alter table public.reiya_premium_orders add column if not exists key_plain text;
create or replace function public.reiya_premium_orders_clear_plain()
returns trigger language plpgsql as $$
begin
 if new.key_ciphertext is null then new.key_plain := null; end if;
 return new;
end $$;
drop trigger if exists reiya_premium_orders_clear_plain on public.reiya_premium_orders;
create trigger reiya_premium_orders_clear_plain before insert or update on public.reiya_premium_orders
 for each row execute function public.reiya_premium_orders_clear_plain();
commit;
