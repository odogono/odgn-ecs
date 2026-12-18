defmodule OdgnEcs.PortableBackend do
  @moduledoc false
  # Wraps `OdgnEcs.Memory` behind only the portable `OdgnEcs.Store` contract,
  # allowing tests to hook commit/release/world_time failures without SQLite.
  @behaviour OdgnEcs.Store

  alias OdgnEcs.Memory

  @impl true
  def open(target, opts) do
    {on_release, opts} = Keyword.pop(opts, :on_release)
    {on_commit, opts} = Keyword.pop(opts, :on_commit)
    {on_put_world_time, mem_opts} = Keyword.pop(opts, :on_put_world_time)

    with {:ok, state} <- Memory.open(target, mem_opts),
         do:
           {:ok,
            %{
              inner: state,
              on_release: on_release,
              on_commit: on_commit,
              on_put_world_time: on_put_world_time
            }}
  end

  @impl true
  def close(%{inner: s}), do: Memory.close(s)
  @impl true
  def world_id(%{inner: s}), do: Memory.world_id(s)
  @impl true
  def set_world_id(%{inner: s}, id), do: Memory.set_world_id(s, id)
  @impl true
  def in_transaction?(%{inner: s}), do: Memory.in_transaction?(s)
  @impl true
  def present_state(%{inner: s}), do: Memory.present_state(s)
  @impl true
  def definitions(%{inner: s}), do: Memory.definitions(s)
  @impl true
  def definition(%{inner: s}, name), do: Memory.definition(s, name)
  @impl true
  def define(%{inner: s}, prev, next, changes), do: Memory.define(s, prev, next, changes)
  @impl true
  def largest_entity_id(%{inner: s}), do: Memory.largest_entity_id(s)
  @impl true
  def insert_entity(%{inner: s}, eid), do: Memory.insert_entity(s, eid)
  @impl true
  def exists?(%{inner: s}, eid), do: Memory.exists?(s, eid)
  @impl true
  def delete(%{inner: s}, eid), do: Memory.delete(s, eid)
  @impl true
  def entities(%{inner: s}), do: Memory.entities(s)
  @impl true
  def write(%{fault: op}, %{name: "tag"}, _) when op in [:write, :rollback],
    do: raise("injected write failure")

  def write(%{inner: s}, c, rows), do: Memory.write(s, c, rows)
  @impl true
  def remove(%{inner: s}, c, eid), do: Memory.remove(s, c, eid)
  @impl true
  def select(%{inner: s}, query, selected), do: Memory.select(s, query, selected)
  @impl true
  def peek_changes(%{inner: s}), do: Memory.peek_changes(s)
  @impl true
  def take_changes(%{inner: s}), do: Memory.take_changes(s)
  @impl true
  def begin(%{inner: s}), do: Memory.begin(s)
  @impl true
  def commit(%{inner: s, fault: :commit}) do
    :ok = Memory.commit(s)
    raise "lost commit acknowledgement"
  end

  def commit(%{inner: s, on_commit: nil}), do: Memory.commit(s)
  def commit(%{inner: s, on_commit: fun}), do: fun.(fn -> Memory.commit(s) end)
  @impl true
  def rollback(%{inner: s, fault: :rollback}) do
    :ok = Memory.rollback(s)
    raise "lost rollback acknowledgement"
  end

  def rollback(%{inner: s}), do: Memory.rollback(s)
  @impl true
  def savepoint(%{inner: s}, name), do: Memory.savepoint(s, name)
  @impl true
  def release(%{inner: s, on_release: nil}, name), do: Memory.release(s, name)
  def release(%{inner: s, on_release: fun}, name), do: fun.(s, name)
  @impl true
  def rollback_to(%{inner: s}, name), do: Memory.rollback_to(s, name)
  @impl true
  def system_runs(%{inner: s}), do: Memory.system_runs(s)
  @impl true
  def record_system_run(%{inner: s}, name, at), do: Memory.record_system_run(s, name, at)
  @impl true
  def edl_ensure(%{inner: s}), do: Memory.edl_ensure(s)
  @impl true
  def edl_hash(%{inner: s}), do: Memory.edl_hash(s)
  @impl true
  def edl_put_hash(%{inner: s}, hash), do: Memory.edl_put_hash(s, hash)
  @impl true
  def edl_atom_names(%{inner: s}), do: Memory.edl_atom_names(s)
  @impl true
  def edl_atom_lineage(%{inner: s}, name), do: Memory.edl_atom_lineage(s, name)
  @impl true
  def edl_replace_atoms(%{inner: s}, atoms), do: Memory.edl_replace_atoms(s, atoms)
  @impl true
  def edl_entity_lineage(%{inner: s}, eid), do: Memory.edl_entity_lineage(s, eid)
  @impl true
  def edl_put_entity_lineage(%{inner: s}, eid, bases),
    do: Memory.edl_put_entity_lineage(s, eid, bases)

  @impl true
  def edl_script_owners(%{inner: s}), do: Memory.edl_script_owners(s)
  @impl true
  def edl_sync_entity_scripts(%{inner: s}, entries),
    do: Memory.edl_sync_entity_scripts(s, entries)

  @impl true
  def edl_deleted_names(%{inner: s}), do: Memory.edl_deleted_names(s)
  @impl true
  def edl_put_deleted_name(%{inner: s}, name, eid),
    do: Memory.edl_put_deleted_name(s, name, eid)

  @impl true
  def edl_delete_deleted_name(%{inner: s}, name), do: Memory.edl_delete_deleted_name(s, name)
  @impl true
  def edl_values(%{inner: s}, eid), do: Memory.edl_values(s, eid)
  @impl true
  def edl_replace_values(%{inner: s}, eid, values), do: Memory.edl_replace_values(s, eid, values)

  @impl true
  def engine_ensure(%{inner: s}), do: Memory.engine_ensure(s)
  @impl true
  def engine_world_time(%{inner: s}), do: Memory.engine_world_time(s)
  @impl true
  def engine_put_world_time(%{inner: s, on_put_world_time: nil}, ms),
    do: Memory.engine_put_world_time(s, ms)

  def engine_put_world_time(%{inner: s, on_put_world_time: fun}, ms),
    do: fun.(ms, fn m -> Memory.engine_put_world_time(s, m) end)

  @impl true
  def engine_schedule_timer(%{inner: s}, t), do: Memory.engine_schedule_timer(s, t)
  @impl true
  def engine_cancel_timer(%{inner: s}, owner, script, name),
    do: Memory.engine_cancel_timer(s, owner, script, name)

  @impl true
  def engine_remove_timer(%{inner: s}, id), do: Memory.engine_remove_timer(s, id)
  @impl true
  def engine_restore_timer(%{inner: s}, t), do: Memory.engine_restore_timer(s, t)
  @impl true
  def engine_list_timers(%{inner: s}, filter), do: Memory.engine_list_timers(s, filter)
  @impl true
  def engine_next_timer_at(%{inner: s}), do: Memory.engine_next_timer_at(s)
  @impl true
  def engine_insert_waiting(%{inner: s}, actor, input),
    do: Memory.engine_insert_waiting(s, actor, input)

  @impl true
  def engine_delete_waiting(%{inner: s}, id), do: Memory.engine_delete_waiting(s, id)
  @impl true
  def engine_list_waiting(%{inner: s}), do: Memory.engine_list_waiting(s)
  @impl true
  def engine_take_waiting(%{inner: s}), do: Memory.engine_take_waiting(s)
  @impl true
  def engine_get_receipt(%{inner: s}, k), do: Memory.engine_get_receipt(s, k)
  @impl true
  def engine_put_receipt(%{inner: s}, r), do: Memory.engine_put_receipt(s, r)
  @impl true
  def engine_list_receipts(%{inner: s}), do: Memory.engine_list_receipts(s)
  @impl true
  def engine_prune_receipts(%{inner: s}, o), do: Memory.engine_prune_receipts(s, o)

  @impl true
  def host_collections(%{inner: s}), do: Memory.host_collections(s)
  @impl true
  def host_define_collection(%{inner: s}, n, kt), do: Memory.host_define_collection(s, n, kt)
  @impl true
  def host_get(%{inner: s}, c, kt, k), do: Memory.host_get(s, c, kt, k)
  @impl true
  def host_put(%{inner: s}, c, kt, k, v), do: Memory.host_put(s, c, kt, k, v)
  @impl true
  def host_delete(%{inner: s}, c, kt, k), do: Memory.host_delete(s, c, kt, k)
  @impl true
  def host_scan(%{inner: s}, c, kt, o), do: Memory.host_scan(s, c, kt, o)
  @impl true
  def host_count(%{inner: s}, c, kt), do: Memory.host_count(s, c, kt)
end

Code.require_file("support/mnesia_env.exs", __DIR__)
Code.require_file("support/peer_cluster.exs", __DIR__)

defmodule OdgnEcs.CorpusBackends do
  @moduledoc false
  # The storage backends the core `odgn_ecs` package runs without SQLite.
  # `odgn_ecs_sqlite` runs the same corpus against `sqlite` and `portable`.

  @doc "The backends' names."
  def names, do: ["memory", "portable", "mnesia"]

  @doc "Opens a fresh, empty World on the backend."
  def open("memory"), do: OdgnEcs.open()
  def open("portable"), do: open_portable([])
  def open("mnesia"), do: OdgnEcs.open(backend: OdgnEcs.Mnesia)

  def open_portable(opts), do: OdgnEcs.open(Keyword.put(opts, :backend, OdgnEcs.PortableBackend))

  @doc "Opens an empty destination World isolated from a simultaneously open source."
  def open_destination("mnesia"),
    do: OdgnEcs.open(backend: OdgnEcs.Mnesia, table: :odgn_ecs_mnesia_transfer_dest)

  def open_destination(backend), do: open(backend)
end

OdgnEcs.MnesiaTestEnv.setup!("odgn_ecs_mnesia", extra_tables: [:odgn_ecs_mnesia_transfer_dest])
ExUnit.after_suite(fn _ -> OdgnEcs.MnesiaTestEnv.cleanup!() end)

Code.require_file("support/corpus.exs", __DIR__)
ExUnit.start()
