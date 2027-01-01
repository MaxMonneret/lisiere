-- Base de données de Promenons-nous (Supabase / PostgreSQL).
-- Peut être relancé sans effacer de données.
--
-- Les tables sont dans un schéma non exposé : l'appli ne passe que par les
-- fonctions en bas de ce fichier. La clé publique peut donc être visible.

create schema if not exists prive;
revoke all on schema prive from public, anon, authenticated;

create table if not exists prive.signalements (
  id uuid primary key,
  type text not null check (type in ('panneau', 'chasseurs', 'tirs', 'chiens')),
  lat double precision not null,
  lng double precision not null,
  vu_le timestamptz not null,
  dernier_vu timestamptz not null,
  expire_le timestamptz not null,
  recu_le timestamptz not null default now(),
  jeton uuid
);
alter table prive.signalements add column if not exists pseudo text;
create index if not exists signalements_expire on prive.signalements (expire_le);
create index if not exists signalements_vu on prive.signalements (vu_le);
create index if not exists signalements_recu on prive.signalements (recu_le);

create table if not exists prive.votes (
  signalement uuid not null references prive.signalements (id) on delete cascade,
  jeton uuid not null,
  present boolean not null,
  le timestamptz not null default now(),
  primary key (signalement, jeton)
);

alter table prive.signalements enable row level security;
alter table prive.votes enable row level security;

-- Anciennes signatures, remplacées ci-dessous.
drop function if exists public.signaler(uuid, text, double precision, double precision, timestamptz, uuid);
drop function if exists public.lister(double precision, double precision, double precision, double precision, uuid);

create or replace function public.signaler(
  p_id uuid, p_type text, p_lat double precision, p_lng double precision,
  p_vu_le timestamptz, p_jeton uuid, p_pseudo text default null
) returns void language plpgsql security definer set search_path = '' as $$
declare
  v_vu timestamptz := least(p_vu_le, now());
begin
  if p_id is null or p_jeton is null or p_vu_le is null then
    raise exception 'Signalement incomplet.';
  end if;
  if p_type is null or p_type not in ('panneau', 'chasseurs', 'tirs', 'chiens') then
    raise exception 'Type de signalement inconnu.';
  end if;
  if p_lat is null or p_lng is null
     or not (p_lat between 41 and 51.5) or not (p_lng between -5.5 and 10) then
    raise exception 'Position hors de France métropolitaine.';
  end if;
  if v_vu < now() - interval '3 hours' then
    raise exception 'Signalement trop ancien.';
  end if;
  if exists (select 1 from prive.signalements where id = p_id) then
    return; -- renvoi après une coupure réseau
  end if;
  if (select count(*) from prive.signalements
      where jeton = p_jeton and recu_le > now() - interval '1 hour') >= 6 then
    raise exception 'Tu as déjà envoyé 6 signalements en une heure.';
  end if;
  if (select count(*) from prive.signalements
      where recu_le > now() - interval '1 hour') >= 300 then
    raise exception 'Trop de signalements en ce moment, réessaie plus tard.';
  end if;

  -- Ménage : ni pseudo ni lien avec un téléphone après 7 jours, effacement après 1 an.
  delete from prive.signalements where vu_le < now() - interval '1 year';
  delete from prive.votes where le < now() - interval '7 days';
  update prive.signalements set jeton = null, pseudo = null
    where jeton is not null and recu_le < now() - interval '7 days';

  insert into prive.signalements (id, type, lat, lng, vu_le, dernier_vu, expire_le, jeton, pseudo)
  values (p_id, p_type,
    round((p_lat / 0.002)::numeric) * 0.002,
    round((p_lng / 0.002)::numeric) * 0.002,
    v_vu, v_vu, v_vu + interval '3 hours', p_jeton,
    nullif(trim(left(regexp_replace(p_pseudo, '[[:cntrl:]<>@/]', '', 'g'), 20)), ''))
  on conflict (id) do nothing;
end $$;

create or replace function public.voter(p_id uuid, p_present boolean, p_jeton uuid)
returns void language plpgsql security definer set search_path = '' as $$
declare
  s prive.signalements;
begin
  if p_present is null or p_jeton is null then
    raise exception 'Avis incomplet.';
  end if;
  select * into s from prive.signalements where id = p_id and expire_le > now() for update;
  if not found then
    raise exception 'Ce signalement n''est plus actif.';
  end if;
  if s.jeton = p_jeton then
    raise exception 'Tu ne peux pas confirmer ton propre signalement.';
  end if;
  insert into prive.votes (signalement, jeton, present) values (p_id, p_jeton, p_present)
  on conflict (signalement, jeton) do update set present = excluded.present, le = now();

  if p_present then
    update prive.signalements
    set dernier_vu = now(),
        expire_le = greatest(expire_le, least(now() + interval '3 hours', vu_le + interval '12 hours'))
    where id = p_id;
  elsif (select count(*) from prive.votes
         where signalement = p_id and not present and le >= s.dernier_vu) >= 2 then
    update prive.signalements set expire_le = now() where id = p_id;
  end if;
end $$;

create or replace function public.annuler(p_id uuid, p_jeton uuid)
returns void language sql security definer set search_path = '' as $$
  delete from prive.signalements where id = p_id and jeton = p_jeton;
$$;

create or replace function public.lister(
  p_sud double precision, p_ouest double precision,
  p_nord double precision, p_est double precision, p_jeton uuid
) returns table (
  id uuid, type text, lat double precision, lng double precision,
  dernier_vu timestamptz, expire_le timestamptz,
  confirmations bigint, mien boolean, mon_avis boolean,
  vu_le timestamptz, pseudo text
) language sql stable security definer set search_path = '' as $$
  select s.id, s.type, s.lat, s.lng, s.dernier_vu, s.expire_le,
    (select count(*) from prive.votes v where v.signalement = s.id and v.present),
    coalesce(s.jeton = p_jeton, false),
    (select v.present from prive.votes v where v.signalement = s.id and v.jeton = p_jeton),
    s.vu_le, s.pseudo
  from prive.signalements s
  where s.expire_le > now()
    and s.lat between p_sud and p_nord and s.lng between p_ouest and p_est
  order by s.dernier_vu desc limit 500;
$$;

-- Nombre de dimanches avec au moins un signalement, sur les 8 derniers.
create or replace function public.dimanches(
  p_sud double precision, p_ouest double precision,
  p_nord double precision, p_est double precision
) returns table (lat double precision, lng double precision, nb bigint)
language sql stable security definer set search_path = '' as $$
  with j as (
    select round((s.lat / 0.01)::numeric) * 0.01 as la,
           round((s.lng / 0.014)::numeric) * 0.014 as lo,
           (s.vu_le at time zone 'Europe/Paris')::date as jour
    from prive.signalements s
    where s.vu_le > now() - interval '58 days'
      and s.lat between p_sud and p_nord and s.lng between p_ouest and p_est
  )
  select la::double precision, lo::double precision, count(distinct jour)
  from j
  where extract(dow from jour) = 0
    and jour > (now() at time zone 'Europe/Paris')::date - 56
  group by la, lo order by 3 desc limit 500;
$$;

revoke all on function
  public.signaler(uuid, text, double precision, double precision, timestamptz, uuid, text),
  public.voter(uuid, boolean, uuid),
  public.annuler(uuid, uuid),
  public.lister(double precision, double precision, double precision, double precision, uuid),
  public.dimanches(double precision, double precision, double precision, double precision)
from public;
grant execute on function
  public.signaler(uuid, text, double precision, double precision, timestamptz, uuid, text),
  public.voter(uuid, boolean, uuid),
  public.annuler(uuid, uuid),
  public.lister(double precision, double precision, double precision, double precision, uuid),
  public.dimanches(double precision, double precision, double precision, double precision)
to anon, authenticated;

-- Une ligne par téléphone prévenu, pour dire à l'auteur que son signalement a servi.
create table if not exists prive.alertes (
  signalement uuid not null references prive.signalements (id) on delete cascade,
  jeton uuid not null,
  le timestamptz not null default now(),
  primary key (signalement, jeton)
);
alter table prive.alertes enable row level security;

create or replace function public.prevenu(p_id uuid, p_jeton uuid)
returns void language sql security definer set search_path = '' as $$
  delete from prive.alertes where le < now() - interval '7 days';
  insert into prive.alertes (signalement, jeton)
  select s.id, p_jeton from prive.signalements s
  where s.id = p_id and p_jeton is not null and s.expire_le > now() and s.jeton is distinct from p_jeton
  on conflict do nothing;
$$;

create or replace function public.mes_signalements(p_jeton uuid)
returns table (id uuid, confirmations bigint, prevenus bigint)
language sql stable security definer set search_path = '' as $$
  select s.id,
    (select count(*) from prive.votes v where v.signalement = s.id and v.present),
    (select count(*) from prive.alertes a where a.signalement = s.id)
  from prive.signalements s where s.jeton = p_jeton and s.recu_le > now() - interval '7 days';
$$;

-- Activité d'un secteur : chiffres de la semaine et signalements des dernières 24 h.
create or replace function public.activite(
  p_sud double precision, p_ouest double precision,
  p_nord double precision, p_est double precision
) returns json language sql stable security definer set search_path = '' as $$
  with s as (
    select * from prive.signalements
    where vu_le > now() - interval '7 days'
      and lat between p_sud and p_nord and lng between p_ouest and p_est
  ), v as (select v.* from prive.votes v join s on s.id = v.signalement)
  select json_build_object(
    'signalements', (select count(*) from s),
    'prevenus', (select count(*) from prive.alertes a join s on s.id = a.signalement),
    'participants', (select count(*) from (select jeton from s where jeton is not null union select jeton from v) p),
    'fil', coalesce((select json_agg(f) from (
      select s.type, s.lat, s.lng, s.vu_le, s.pseudo, s.expire_le > now() as actif,
        (select count(*) from v where v.signalement = s.id and v.present) as confirmations
      from s where s.vu_le > now() - interval '24 hours'
      order by s.vu_le desc limit 30) f), '[]'::json));
$$;

revoke all on function
  public.prevenu(uuid, uuid), public.mes_signalements(uuid),
  public.activite(double precision, double precision, double precision, double precision)
from public;
grant execute on function
  public.prevenu(uuid, uuid), public.mes_signalements(uuid),
  public.activite(double precision, double precision, double precision, double precision)
to anon, authenticated;
