-- ============================================================================
-- 0014 — Reply in thread
--
--   • email_replies keeps the CC list, the Message-ID and the References
--     header of every incoming reply, so an answer sent from the CRM lands in
--     the same conversation (In-Reply-To / References) and copies everyone who
--     was on it — e.g. a colleague the prospect copied in.
--   • email_record_reply stores them and also finds our reply+<token> address
--     when it is on CC rather than To.
--   The answer itself is sent by the send-email function (reply_id mode).
--
-- Run AFTER 0013. Idempotent.
-- ============================================================================

alter table sportconn.email_replies
  add column if not exists cc_addresses      jsonb not null default '[]'::jsonb check (jsonb_typeof(cc_addresses) = 'array'),
  add column if not exists message_id        text,
  add column if not exists references_header text;

create or replace function sportconn.email_record_reply(p jsonb)
returns jsonb language plpgsql security definer set search_path = sportconn, public as $$
declare
  pid       text := nullif(trim(coalesce(p->>'provider_id', '')), '');
  raw_from  text := coalesce(p->>'from', '');
  v_from    text;
  v_name    text;
  v_to      jsonb := case when jsonb_typeof(p->'to') = 'array' then p->'to' else '[]'::jsonb end;
  v_cc      jsonb := case when jsonb_typeof(p->'cc') = 'array' then p->'cc' else '[]'::jsonb end;
  addr      text;
  tok       text;
  m         sportconn.email_messages;
  v_lead    uuid;
  matched   text := 'none';
  v_reply   uuid;
  v_recv    timestamptz;
  l         sportconn.leads;
  notify    jsonb := '[]'::jsonb;
  uid       uuid;
begin
  if pid is null then
    return jsonb_build_object('ok', false, 'error', 'missing_provider_id');
  end if;
  if exists (select 1 from email_replies where provider_id = pid) then
    return jsonb_build_object('ok', true, 'duplicate', true);
  end if;
  v_from := lower((regexp_match(raw_from, '([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})'))[1]);
  if v_from is null then
    return jsonb_build_object('ok', false, 'error', 'invalid_from');
  end if;
  v_name := nullif(trim(both ' "' from regexp_replace(raw_from, '<[^>]*>', '')), '');
  if v_name is not null and lower(v_name) = v_from then v_name := null; end if;
  begin
    v_recv := coalesce(nullif(p->>'received_at', '')::timestamptz, now());
  exception when others then
    v_recv := now();
  end;

  -- 1) the reply address (on To or CC) carries the message's reply token
  for addr in select jsonb_array_elements_text(v_to || v_cc) loop
    tok := (regexp_match(addr, 'reply\+([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})@', 'i'))[1];
    if tok is not null then
      select * into m from email_messages where reply_token = tok::uuid;
      if m.id is not null then matched := 'reply_address'; exit; end if;
    end if;
  end loop;
  -- 2) otherwise the latest email we sent to that address
  if m.id is null then
    select * into m from email_messages
     where to_email = v_from and sent_at is not null order by sent_at desc limit 1;
    if m.id is not null then matched := 'sender_address'; end if;
  end if;
  v_lead := m.lead_id;
  -- 3) otherwise a lead or contact with that address
  if v_lead is null then
    select o.lead_id into v_lead from outreach o
     where o.direction = 'outbound' and lower(o.recipient) = v_from and o.lead_id is not null
     order by o.occurred_at desc limit 1;
    if v_lead is null then
      select l2.id into v_lead from leads l2 where lower(coalesce(l2.email, '')) like '%' || v_from || '%' limit 1;
    end if;
    if v_lead is null then
      select c.lead_id into v_lead from lead_contacts c where lower(c.email) = v_from limit 1;
    end if;
    if v_lead is not null then matched := 'sender_address'; end if;
  end if;

  insert into email_replies (provider_id, lead_id, email_message_id, matched_by, from_email, from_name,
                             to_addresses, cc_addresses, subject, body_text, received_at,
                             message_id, references_header)
  values (pid, v_lead, m.id, matched, v_from, v_name, v_to, v_cc, left(p->>'subject', 300),
          left(p->>'text', 20000), v_recv,
          nullif(left(p->>'message_id', 300), ''), nullif(left(p->>'references', 8000), ''))
  returning id into v_reply;

  if v_lead is not null then
    insert into outreach (lead_id, channel, direction, subject, body, outcome, recipient, external_id, occurred_at)
    values (v_lead, 'email', 'inbound', left(coalesce(p->>'subject', 'Reply'), 300), left(p->>'text', 5000),
            'replied', v_from, pid, v_recv);
    if m.id is not null then
      update outreach set outcome = 'replied' where id = m.outreach_id;
      update email_messages set replied_at = coalesce(replied_at, v_recv) where id = m.id;
    end if;
    -- a reply stops every pending follow-up to this company
    update email_messages set status = 'cancelled', error = 'They replied, so the follow-up was stopped'
     where lead_id = v_lead and status in ('draft', 'approved') and sequence_step > 1;

    select * into l from leads where id = v_lead;
    for uid in select distinct x from unnest(array[m.reviewed_by, l.assigned_to]) as x where x is not null loop
      insert into notifications (user_id, lead_id, type, title, body)
      values (uid, v_lead, 'email_reply', 'Reply from ' || coalesce(v_name, v_from),
              coalesce(l.company_name, l.full_name) || ' · ' || coalesce(p->>'subject', ''));
      notify := notify || coalesce((select jsonb_build_array(jsonb_build_object('email', u.email, 'full_name', u.full_name))
                                      from users u where u.id = uid and u.email not like '%.internal'), '[]'::jsonb);
    end loop;
  end if;

  return jsonb_build_object('ok', true, 'reply_id', v_reply, 'lead_id', v_lead, 'email_id', m.id,
                            'matched_by', matched, 'notify', notify,
                            'company', coalesce(l.company_name, l.full_name));
end; $$;

revoke all on function sportconn.email_record_reply(jsonb) from public, anon, authenticated;
grant execute on function sportconn.email_record_reply(jsonb) to service_role;
