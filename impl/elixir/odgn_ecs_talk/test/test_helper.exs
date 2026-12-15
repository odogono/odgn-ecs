defmodule OdgnEcsTalk.Case do
  @moduledoc false
  alias OdgnEcs.{Column, Component}

  @epoch ~U[2000-01-01 00:00:00Z]

  @defs [
    %Component{name: "meta", columns: [%Column{name: "props", type: :json}]},
    %Component{
      name: "stats",
      columns: [
        %Column{name: "hp", type: :int},
        %Column{name: "mood", type: :string, default: "calm"}
      ]
    },
    %Component{name: "item", columns: [%Column{name: "weight", type: :float, default: 1}]},
    %Component{
      name: "link",
      columns: [
        %Column{name: "locked", type: :boolean, default: false},
        %Column{name: "to", type: :eid}
      ]
    }
  ]

  @doc "A World built from `edl`, at `path` (in memory by default)."
  def world(edl, path \\ ":memory:") do
    {:ok, world} = OdgnEcs.open(path)

    world =
      Enum.reduce(OdgnEcsTalk.components() ++ @defs, world, fn c, w ->
        elem(OdgnEcs.define(w, c), 1)
      end)

    {:ok, world, _} = OdgnEdl.load(world, edl)
    world
  end

  def talk(world, opts \\ []) do
    test = self()

    {:ok, talk} =
      OdgnEcsTalk.start(world, Keyword.put_new(opts, :on_show, &send(test, {:show, &1, &2})))

    talk
  end

  def id(world, name), do: OdgnEdl.entity_named(world, name)

  def now(ms \\ 0), do: DateTime.add(@epoch, ms, :millisecond)

  @doc "Requests a message of an entity, Pumping until it settles."
  def ask(talk, eid, message, args \\ []) do
    {:ok, pending} = OdgnEcsTalk.request(talk, eid, message, args, now())
    settle(talk, pending)
  end

  def settle(talk, pending, tries \\ 20) do
    case NorthTalk.await(pending, 0) do
      {:error, %NorthTalk.HostError{code: "timeout"}} when tries > 0 ->
        {:ok, _} = OdgnEcsTalk.pump(talk, now())
        settle(talk, pending, tries - 1)

      result ->
        result
    end
  end

  def value({:ok, %NorthTalk.Result{value: v}}), do: v
  def value(other), do: other
end

defmodule OdgnEcsEngine.Corpus do
  @moduledoc false
  # The shared cases in corpus/ (corpus/README.md). A missing or empty suite,
  # or a file without cases, fails compilation rather than testing nothing.

  @dir Path.expand("../../../../corpus", __DIR__)

  @doc "The suite's files as `{path, \"suite/file.json\", spec}`."
  def suite!(name) do
    files = Path.wildcard(Path.join([@dir, name, "*.json"]))
    if files == [], do: raise("corpus/#{name} has no cases")

    for file <- files do
      spec = file |> File.read!() |> JSON.decode!()
      label = "#{name}/#{Path.basename(file)}"

      if not is_list(spec["cases"]) or spec["cases"] == [],
        do: raise("corpus/#{label} has no cases")

      {file, label, spec}
    end
  end
end

defmodule OdgnEcsTalk.PortableBackend do
  @moduledoc false
  # Wraps an `OdgnEcs.Store` backend (`OdgnEcs.SQLite` or `OdgnEcs.Memory`)
  # behind only the portable `OdgnEcs.Store` contract and adds a transactional
  # test outbox that honours nested savepoints and rollbacks, proving the
  # adapter and Step corpus never reach into SQLite.
  @behaviour OdgnEcs.Store

  def push_outbox(%OdgnEcs{backend: __MODULE__, state: %{outbox: outbox}}, item) do
    Agent.update(outbox, fn %{rows: rows} = st -> %{st | rows: rows ++ [item]} end)
  end

  def take_outbox(%OdgnEcs{backend: __MODULE__, state: %{outbox: outbox}}) do
    Agent.get_and_update(outbox, fn %{rows: rows} = st -> {rows, %{st | rows: []}} end)
  end

  @impl true
  def open(target, opts) do
    {mod, inner_opts} = Keyword.pop(opts, :inner, OdgnEcs.SQLite)

    with {:ok, state} <- mod.open(target, inner_opts),
         {:ok, outbox} <- Agent.start_link(fn -> %{rows: [], stack: []} end) do
      {:ok, %{mod: mod, inner: state, outbox: outbox}}
    end
  end

  @impl true
  def close(%{mod: m, inner: s, outbox: outbox}) do
    if Process.alive?(outbox), do: Agent.stop(outbox)
    m.close(s)
  end

  @impl true
  def world_id(%{mod: m, inner: s}), do: m.world_id(s)

  @impl true
  def definitions(%{mod: m, inner: s}), do: m.definitions(s)
  @impl true
  def definition(%{mod: m, inner: s}, name), do: m.definition(s, name)
  @impl true
  def define(%{mod: m, inner: s}, prev, next, changes), do: m.define(s, prev, next, changes)
  @impl true
  def create(%{mod: m, inner: s}), do: m.create(s)
  @impl true
  def exists?(%{mod: m, inner: s}, eid), do: m.exists?(s, eid)
  @impl true
  def delete(%{mod: m, inner: s}, eid), do: m.delete(s, eid)
  @impl true
  def entities(%{mod: m, inner: s}), do: m.entities(s)
  @impl true
  def write(%{mod: m, inner: s}, c, rows), do: m.write(s, c, rows)
  @impl true
  def remove(%{mod: m, inner: s}, c, eid), do: m.remove(s, c, eid)
  @impl true
  def select(%{mod: m, inner: s}, q, selected), do: m.select(s, q, selected)
  @impl true
  def take_changes(%{mod: m, inner: s}), do: m.take_changes(s)
  @impl true
  def system_runs(%{mod: m, inner: s}), do: m.system_runs(s)
  @impl true
  def record_system_run(%{mod: m, inner: s}, name, at), do: m.record_system_run(s, name, at)

  @impl true
  def begin(%{mod: m, inner: s, outbox: outbox}) do
    with :ok <- m.begin(s) do
      Agent.update(outbox, fn %{rows: rows, stack: stack} = st ->
        %{st | stack: [{:tx, rows} | stack]}
      end)
    end
  end

  @impl true
  def commit(%{mod: m, inner: s, outbox: outbox}) do
    with :ok <- m.commit(s) do
      Agent.update(outbox, fn %{stack: stack} = st ->
        case Enum.split_while(stack, fn f -> elem(f, 0) != :tx end) do
          {_, [{:tx, _} | rest]} -> %{st | stack: rest}
          _ -> %{st | stack: []}
        end
      end)
    end
  end

  @impl true
  def rollback(%{mod: m, inner: s, outbox: outbox}) do
    with :ok <- m.rollback(s) do
      Agent.update(outbox, fn %{stack: stack} = st ->
        case Enum.split_while(stack, fn f -> elem(f, 0) != :tx end) do
          {_, [{:tx, saved} | rest]} -> %{st | rows: saved, stack: rest}
          _ -> st
        end
      end)
    end
  end

  @impl true
  def savepoint(%{mod: m, inner: s, outbox: outbox}, name) do
    with :ok <- m.savepoint(s, name) do
      Agent.update(outbox, fn %{rows: rows, stack: stack} = st ->
        %{st | stack: [{:savepoint, name, rows} | stack]}
      end)
    end
  end

  @impl true
  def release(%{mod: m, inner: s, outbox: outbox}, name) do
    with :ok <- m.release(s, name) do
      Agent.update(outbox, fn %{stack: stack} = st ->
        case Enum.split_while(stack, &(!match?({:savepoint, ^name, _}, &1))) do
          {_, [{:savepoint, ^name, _} | rest]} -> %{st | stack: rest}
          _ -> st
        end
      end)
    end
  end

  @impl true
  def rollback_to(%{mod: m, inner: s, outbox: outbox}, name) do
    with :ok <- m.rollback_to(s, name) do
      Agent.update(outbox, fn %{stack: stack} = st ->
        case Enum.split_while(stack, &(!match?({:savepoint, ^name, _}, &1))) do
          {_, [{:savepoint, ^name, saved} | rest]} -> %{st | rows: saved, stack: rest}
          _ -> st
        end
      end)
    end
  end

  @impl true
  def edl_ensure(%{mod: m, inner: s}), do: m.edl_ensure(s)
  @impl true
  def edl_hash(%{mod: m, inner: s}), do: m.edl_hash(s)
  @impl true
  def edl_put_hash(%{mod: m, inner: s}, hash), do: m.edl_put_hash(s, hash)
  @impl true
  def edl_atom_names(%{mod: m, inner: s}), do: m.edl_atom_names(s)
  @impl true
  def edl_atom_lineage(%{mod: m, inner: s}, name), do: m.edl_atom_lineage(s, name)
  @impl true
  def edl_replace_atoms(%{mod: m, inner: s}, atoms), do: m.edl_replace_atoms(s, atoms)
  @impl true
  def edl_entity_lineage(%{mod: m, inner: s}, eid), do: m.edl_entity_lineage(s, eid)
  @impl true
  def edl_put_entity_lineage(%{mod: m, inner: s}, eid, bases),
    do: m.edl_put_entity_lineage(s, eid, bases)

  @impl true
  def edl_script_owners(%{mod: m, inner: s}), do: m.edl_script_owners(s)
  @impl true
  def edl_sync_entity_scripts(%{mod: m, inner: s}, entries),
    do: m.edl_sync_entity_scripts(s, entries)

  @impl true
  def edl_deleted_names(%{mod: m, inner: s}), do: m.edl_deleted_names(s)
  @impl true
  def edl_put_deleted_name(%{mod: m, inner: s}, name, eid),
    do: m.edl_put_deleted_name(s, name, eid)

  @impl true
  def edl_delete_deleted_name(%{mod: m, inner: s}, name), do: m.edl_delete_deleted_name(s, name)
  @impl true
  def edl_values(%{mod: m, inner: s}, eid), do: m.edl_values(s, eid)
  @impl true
  def edl_replace_values(%{mod: m, inner: s}, eid, values),
    do: m.edl_replace_values(s, eid, values)

  @impl true
  def engine_ensure(%{mod: m, inner: s}), do: m.engine_ensure(s)
  @impl true
  def engine_world_time(%{mod: m, inner: s}), do: m.engine_world_time(s)
  @impl true
  def engine_put_world_time(%{mod: m, inner: s}, ms), do: m.engine_put_world_time(s, ms)
  @impl true
  def engine_schedule_timer(%{mod: m, inner: s}, t), do: m.engine_schedule_timer(s, t)
  @impl true
  def engine_cancel_timer(%{mod: m, inner: s}, o, sc, n), do: m.engine_cancel_timer(s, o, sc, n)
  @impl true
  def engine_remove_timer(%{mod: m, inner: s}, id), do: m.engine_remove_timer(s, id)
  @impl true
  def engine_list_timers(%{mod: m, inner: s}, filter), do: m.engine_list_timers(s, filter)
  @impl true
  def engine_next_timer_at(%{mod: m, inner: s}), do: m.engine_next_timer_at(s)
  @impl true
  def engine_insert_waiting(%{mod: m, inner: s}, actor, input),
    do: m.engine_insert_waiting(s, actor, input)

  @impl true
  def engine_delete_waiting(%{mod: m, inner: s}, id), do: m.engine_delete_waiting(s, id)
  @impl true
  def engine_take_waiting(%{mod: m, inner: s}), do: m.engine_take_waiting(s)
end

ExUnit.start()
