-- Shipping: an invoice can carry a shipping amount on top of its pieces (delivery orders). The
-- invoice total and the payments include it; the Odoo sheet gets one more line on the shipping
-- product (internal reference in app_settings, O172410 in RAVIN's Odoo) at that price, discount 0.

alter table public.invoices
  add column if not exists shipping_amount bigint not null default 0 check (shipping_amount >= 0);

insert into public.app_settings (key, value)
values ('shipping_product_code', to_jsonb('O172410'::text))
on conflict (key) do nothing;

create or replace function public.app_bootstrap()
returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  v_account public.accounts%rowtype;
  v_branch public.branches%rowtype;
begin
  select * into v_account from public.accounts where user_id = auth.uid() and is_active;
  if not found then
    raise exception 'NO_ACCOUNT' using errcode = '42501';
  end if;
  if v_account.branch_id is not null then
    select * into v_branch from public.branches where id = v_account.branch_id;
  end if;

  return jsonb_build_object(
    'account', jsonb_build_object(
      'id', v_account.id, 'kind', v_account.kind, 'label', v_account.display_name,
      'must_change_pin', v_account.must_change_pin),
    'branch', case when v_branch.id is null then null else jsonb_build_object(
      'id', v_branch.id, 'code', v_branch.code, 'pos_name', v_branch.pos_name) end,
    'default_discount_percent', coalesce(
      (select (value #>> '{}')::numeric from public.app_settings where key = 'default_discount_percent'), 30),
    -- The Odoo product shipping lines are recorded on in the import sheet.
    'shipping_product_code', coalesce(
      (select nullif(trim(value #>> '{}'), '') from public.app_settings where key = 'shipping_product_code'), 'O172410'),
    -- Every offer running today. The seller picks which ones to apply with the customer.
    'offers', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', o.id, 'code', o.code, 'name', o.name, 'buy_qty', o.buy_qty, 'pay_qty', o.pay_qty)
        order by o.pay_qty, o.buy_qty, o.created_at)
      from public.offers o
      where o.is_active
        and (o.starts_on is null or o.starts_on <= (now() at time zone 'Africa/Cairo')::date)
        and (o.ends_on is null or o.ends_on >= (now() at time zone 'Africa/Cairo')::date)), '[]'::jsonb),
    -- Phones that have not updated yet read a single offer: keep giving them the oldest running one.
    'offer', (
      select jsonb_build_object('id', o.id, 'code', o.code, 'name', o.name, 'buy_qty', o.buy_qty, 'pay_qty', o.pay_qty)
      from public.offers o
      where o.is_active
        and (o.starts_on is null or o.starts_on <= (now() at time zone 'Africa/Cairo')::date)
        and (o.ends_on is null or o.ends_on >= (now() at time zone 'Africa/Cairo')::date)
      order by o.created_at
      limit 1),
    'payment_methods', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', m.id, 'name', m.name, 'name_ar', m.name_ar, 'kind', m.kind, 'journal', bpm.journal)
        order by bpm.sort_order, m.name)
      from public.branch_payment_methods bpm
      join public.payment_methods m on m.id = bpm.method_id
      where bpm.branch_id = v_branch.id and bpm.is_active and m.is_active), '[]'::jsonb),
    'employees', coalesce((
      select jsonb_agg(jsonb_build_object('id', e.id, 'name', e.odoo_name, 'in_branch', true) order by e.odoo_name)
      from public.employees e
      where e.is_active
        and (v_branch.id is null or exists (
          select 1 from public.employee_branches eb
          where eb.employee_id = e.id and eb.branch_id = v_branch.id and eb.is_active))), '[]'::jsonb),
    'catalog_version', (select coalesce(max(updated_at), 'epoch'::timestamptz) from public.products)
  );
end;
$$;

create or replace function public.sync_invoice(p_invoice jsonb)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_branch uuid := private.current_branch_id();
  v_branch_code text;
  v_device uuid := (p_invoice ->> 'device_id')::uuid;
  v_seq integer := (p_invoice ->> 'seq')::integer;
  v_number text := p_invoice ->> 'number';
  v_total bigint := (p_invoice ->> 'total')::bigint;
  -- Shipping charged on top of the pieces; the total (and the payments) include it.
  v_shipping bigint := coalesce((p_invoice ->> 'shipping_amount')::bigint, 0);
  v_existing public.invoices%rowtype;
  v_id uuid;
  v_line_count integer;
  v_payment_count integer;
  v_lines_sale bigint;
  v_lines_final bigint;
  v_paid bigint;
  v_notes text[] := '{}';
begin
  if v_branch is null then
    raise exception 'BRANCH_ONLY' using errcode = '42501';
  end if;
  if v_shipping < 0 then
    raise exception 'SHIPPING_INVALID' using errcode = '22023';
  end if;

  select * into v_existing from public.invoices where number = v_number;
  if found then
    if v_existing.branch_id = v_branch and v_existing.device_id = v_device then
      return jsonb_build_object('id', v_existing.id, 'duplicate', true);
    end if;
    raise exception 'INVOICE_NUMBER_TAKEN' using errcode = '23505';
  end if;

  select code into v_branch_code from public.branches where id = v_branch;
  if not exists (select 1 from public.devices where id = v_device and branch_id = v_branch and not is_blocked) then
    raise exception 'DEVICE_NOT_ALLOWED' using errcode = '42501';
  end if;
  if v_number is distinct from v_branch_code || '-APP-' || lpad(v_seq::text, 6, '0') then
    raise exception 'INVOICE_NUMBER_INVALID' using errcode = '22023';
  end if;
  if not exists (
    select 1 from public.invoice_number_blocks
    where device_id = v_device and v_seq between first_seq and last_seq) then
    raise exception 'INVOICE_NUMBER_NOT_RESERVED' using errcode = '22023';
  end if;
  if not exists (select 1 from public.employees where id = (p_invoice ->> 'sales_person_id')::uuid) then
    raise exception 'UNKNOWN_SALES_PERSON' using errcode = '22023';
  end if;

  -- "offers" (a list) from current phones, "offer" (one) from phones that have not updated yet.
  insert into public.invoices (
    number, branch_id, device_id, seq, business_date, sold_at, sales_person_id,
    customer_mobile, customer_name, default_discount_percent, offer,
    unit_count, list_total, sale_total, default_discount_total, offer_discount_total, total, change_given,
    shipping_amount)
  values (
    v_number, v_branch, v_device, v_seq,
    (p_invoice ->> 'business_date')::date, (p_invoice ->> 'sold_at')::timestamptz,
    (p_invoice ->> 'sales_person_id')::uuid,
    nullif(p_invoice ->> 'customer_mobile', ''), nullif(trim(p_invoice ->> 'customer_name'), ''),
    (p_invoice ->> 'default_discount_percent')::numeric,
    coalesce(p_invoice -> 'offers', p_invoice -> 'offer'),
    (p_invoice ->> 'unit_count')::integer, (p_invoice ->> 'list_total')::bigint,
    (p_invoice ->> 'sale_total')::bigint, (p_invoice ->> 'default_discount_total')::bigint,
    (p_invoice ->> 'offer_discount_total')::bigint, v_total,
    coalesce((p_invoice ->> 'change_given')::bigint, 0),
    v_shipping)
  returning id into v_id;

  insert into public.invoice_lines (
    invoice_id, seq, barcode, item_code, size, list_price, sale_price, discountable,
    treatment, discount_percent, discount_amount, final_price)
  select v_id, l.seq, l.barcode, l.item_code, l.size, l.list_price, l.sale_price, l.discountable,
    l.treatment, l.discount_percent, l.discount_amount, l.final_price
  from jsonb_to_recordset(p_invoice -> 'lines') as l(
    seq integer, barcode text, item_code text, size text, list_price bigint, sale_price bigint,
    discountable boolean, treatment public.unit_treatment, discount_percent numeric,
    discount_amount bigint, final_price bigint);
  get diagnostics v_line_count = row_count;

  insert into public.invoice_payments (invoice_id, method_id, journal, amount)
  select v_id, bpm.method_id, bpm.journal, p.amount
  from jsonb_to_recordset(p_invoice -> 'payments') as p(method_id uuid, amount bigint)
  join public.branch_payment_methods bpm on bpm.branch_id = v_branch and bpm.method_id = p.method_id;
  get diagnostics v_payment_count = row_count;
  if v_payment_count <> jsonb_array_length(coalesce(p_invoice -> 'payments', '[]'::jsonb)) then
    raise exception 'PAYMENT_METHOD_NOT_IN_BRANCH' using errcode = '22023';
  end if;

  select coalesce(sum(sale_price), 0), coalesce(sum(final_price), 0)
  into v_lines_sale, v_lines_final from public.invoice_lines where invoice_id = v_id;
  select coalesce(sum(amount), 0) into v_paid from public.invoice_payments where invoice_id = v_id;
  if v_line_count <> (p_invoice ->> 'unit_count')::integer then
    v_notes := v_notes || 'piece count differs from lines';
  end if;
  if v_lines_sale <> (p_invoice ->> 'sale_total')::bigint then
    v_notes := v_notes || 'sale total differs from lines';
  end if;
  if abs(v_lines_final + v_shipping - v_total) > v_line_count then
    v_notes := v_notes || 'total differs from lines';
  end if;
  if v_paid <> v_total then
    v_notes := v_notes || 'payments differ from total';
  end if;
  if cardinality(v_notes) > 0 then
    update public.invoices set needs_review = true, review_note = array_to_string(v_notes, '; ') where id = v_id;
  end if;

  update public.devices set last_synced_at = now(), last_seen_at = now() where id = v_device;
  return jsonb_build_object('id', v_id, 'duplicate', false, 'needs_review', cardinality(v_notes) > 0);
end;
$$;
