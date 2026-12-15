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
  # Wraps `OdgnEcs.SQLite` behind only the portable `OdgnEcs.Store` contract
  # and adds a transactional test outbox that honours nested savepoints and
  # rollbacks, proving the adapter and Step corpus never reach into SQLite.
  @behaviour OdgnEcs.Store

  alias OdgnEcs.SQLite

  def push_outbox(%OdgnEcs{backend: __MODULE__, state: %{outbox: outbox}}, item) do
    Agent.update(outbox, fn %{rows: rows} = st -> %{st | rows: rows ++ [item]} end)
  end

  def take_outbox(%OdgnEcs{backend: __MODULE__, state: %{outbox: outbox}}) do
    Agent.get_and_update(outbox, fn %{rows: rows} = st -> {rows, %{st | rows: []}} end)
  end

  @impl true
  def open(target, opts) do
    with {:ok, state} <- SQLite.open(target, opts),
         {:ok, outbox} <- Agent.start_link(fn -> %{rows: [], stack: []} end) do
      {:ok, %{sqlite: state, outbox: outbox}}
    end
  end

  @impl true
  def close(%{sqlite: s, outbox: outbox}) do
    if Process.alive?(outbox), do: Agent.stop(outbox)
    SQLite.close(s)
  end

  @impl true
  def definitions(%{sqlite: s}), do: SQLite.definitions(s)
  @impl true
  def definition(%{sqlite: s}, name), do: SQLite.definition(s, name)
  @impl true
  def define(%{sqlite: s}, prev, next, changes), do: SQLite.define(s, prev, next, changes)
  @impl true
  def create(%{sqlite: s}), do: SQLite.create(s)
  @impl true
  def exists?(%{sqlite: s}, eid), do: SQLite.exists?(s, eid)
  @impl true
  def delete(%{sqlite: s}, eid), do: SQLite.delete(s, eid)
  @impl true
  def entities(%{sqlite: s}), do: SQLite.entities(s)
  @impl true
  def write(%{sqlite: s}, c, rows), do: SQLite.write(s, c, rows)
  @impl true
  def remove(%{sqlite: s}, c, eid), do: SQLite.remove(s, c, eid)
  @impl true
  def select(%{sqlite: s}, q, selected), do: SQLite.select(s, q, selected)
  @impl true
  def take_changes(%{sqlite: s}), do: SQLite.take_changes(s)
  @impl true
  def system_runs(%{sqlite: s}), do: SQLite.system_runs(s)
  @impl true
  def record_system_run(%{sqlite: s}, name, at), do: SQLite.record_system_run(s, name, at)

  @impl true
  def begin(%{sqlite: s, outbox: outbox}) do
    with :ok <- SQLite.begin(s) do
      Agent.update(outbox, fn %{rows: rows, stack: stack} = st ->
        %{st | stack: [{:tx, rows} | stack]}
      end)
    end
  end

  @impl true
  def commit(%{sqlite: s, outbox: outbox}) do
    with :ok <- SQLite.commit(s) do
      Agent.update(outbox, fn %{stack: stack} = st ->
        case Enum.split_while(stack, fn f -> elem(f, 0) != :tx end) do
          {_, [{:tx, _} | rest]} -> %{st | stack: rest}
          _ -> %{st | stack: []}
        end
      end)
    end
  end

  @impl true
  def rollback(%{sqlite: s, outbox: outbox}) do
    with :ok <- SQLite.rollback(s) do
      Agent.update(outbox, fn %{stack: stack} = st ->
        case Enum.split_while(stack, fn f -> elem(f, 0) != :tx end) do
          {_, [{:tx, saved} | rest]} -> %{st | rows: saved, stack: rest}
          _ -> st
        end
      end)
    end
  end

  @impl true
  def savepoint(%{sqlite: s, outbox: outbox}, name) do
    with :ok <- SQLite.savepoint(s, name) do
      Agent.update(outbox, fn %{rows: rows, stack: stack} = st ->
        %{st | stack: [{:savepoint, name, rows} | stack]}
      end)
    end
  end

  @impl true
  def release(%{sqlite: s, outbox: outbox}, name) do
    with :ok <- SQLite.release(s, name) do
      Agent.update(outbox, fn %{stack: stack} = st ->
        case Enum.split_while(stack, &(!match?({:savepoint, ^name, _}, &1))) do
          {_, [{:savepoint, ^name, _} | rest]} -> %{st | stack: rest}
          _ -> st
        end
      end)
    end
  end

  @impl true
  def rollback_to(%{sqlite: s, outbox: outbox}, name) do
    with :ok <- SQLite.rollback_to(s, name) do
      Agent.update(outbox, fn %{stack: stack} = st ->
        case Enum.split_while(stack, &(!match?({:savepoint, ^name, _}, &1))) do
          {_, [{:savepoint, ^name, saved} | rest]} -> %{st | rows: saved, stack: rest}
          _ -> st
        end
      end)
    end
  end

  @impl true
  def edl_ensure(%{sqlite: s}), do: SQLite.edl_ensure(s)
  @impl true
  def edl_hash(%{sqlite: s}), do: SQLite.edl_hash(s)
  @impl true
  def edl_put_hash(%{sqlite: s}, hash), do: SQLite.edl_put_hash(s, hash)
  @impl true
  def edl_atom_names(%{sqlite: s}), do: SQLite.edl_atom_names(s)
  @impl true
  def edl_atom_lineage(%{sqlite: s}, name), do: SQLite.edl_atom_lineage(s, name)
  @impl true
  def edl_replace_atoms(%{sqlite: s}, atoms), do: SQLite.edl_replace_atoms(s, atoms)
  @impl true
  def edl_entity_lineage(%{sqlite: s}, eid), do: SQLite.edl_entity_lineage(s, eid)
  @impl true
  def edl_put_entity_lineage(%{sqlite: s}, eid, bases),
    do: SQLite.edl_put_entity_lineage(s, eid, bases)

  @impl true
  def edl_script_owners(%{sqlite: s}), do: SQLite.edl_script_owners(s)
  @impl true
  def edl_sync_entity_scripts(%{sqlite: s}, entries),
    do: SQLite.edl_sync_entity_scripts(s, entries)

  @impl true
  def edl_deleted_names(%{sqlite: s}), do: SQLite.edl_deleted_names(s)
  @impl true
  def edl_put_deleted_name(%{sqlite: s}, name, eid),
    do: SQLite.edl_put_deleted_name(s, name, eid)

  @impl true
  def edl_delete_deleted_name(%{sqlite: s}, name), do: SQLite.edl_delete_deleted_name(s, name)
  @impl true
  def edl_values(%{sqlite: s}, eid), do: SQLite.edl_values(s, eid)
  @impl true
  def edl_replace_values(%{sqlite: s}, eid, values),
    do: SQLite.edl_replace_values(s, eid, values)

  @impl true
  def engine_ensure(%{sqlite: s}), do: SQLite.engine_ensure(s)
  @impl true
  def engine_world_time(%{sqlite: s}), do: SQLite.engine_world_time(s)
  @impl true
  def engine_put_world_time(%{sqlite: s}, ms), do: SQLite.engine_put_world_time(s, ms)
  @impl true
  def engine_schedule_timer(%{sqlite: s}, t), do: SQLite.engine_schedule_timer(s, t)
  @impl true
  def engine_cancel_timer(%{sqlite: s}, o, sc, n), do: SQLite.engine_cancel_timer(s, o, sc, n)
  @impl true
  def engine_remove_timer(%{sqlite: s}, id), do: SQLite.engine_remove_timer(s, id)
  @impl true
  def engine_list_timers(%{sqlite: s}, filter), do: SQLite.engine_list_timers(s, filter)
  @impl true
  def engine_next_timer_at(%{sqlite: s}), do: SQLite.engine_next_timer_at(s)
  @impl true
  def engine_insert_waiting(%{sqlite: s}, actor, input),
    do: SQLite.engine_insert_waiting(s, actor, input)

  @impl true
  def engine_delete_waiting(%{sqlite: s}, id), do: SQLite.engine_delete_waiting(s, id)
  @impl true
  def engine_take_waiting(%{sqlite: s}), do: SQLite.engine_take_waiting(s)
end

ExUnit.start()
