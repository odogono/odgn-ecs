# Sparse-change benchmark comparing incremental Query subscriptions against
# rerunning `OdgnEcs.select/3` across memory, Mnesia and SQLite.
#
#   cd impl/elixir/odgn_ecs_sqlite && mix run ../../../bench/subscriptions.exs

alias OdgnEcs.{Column, Component, Mnesia, Subscription}

defmodule SubBench do
  def setup(n, open_args) do
    {:ok, world} = apply(OdgnEcs, :open, open_args)

    {:ok, world} =
      OdgnEcs.define(world, %Component{
        name: "pos",
        columns: [%Column{name: "x", type: :int}, %Column{name: "y", type: :int}]
      })

    {:ok, world} =
      OdgnEcs.define(world, %Component{
        name: "score",
        columns: [%Column{name: "v", type: :int}]
      })

    {:ok, world} =
      OdgnEcs.define(world, %Component{
        name: "meta",
        columns: [%Column{name: "label", type: :string}]
      })

    :ok = OdgnEcs.begin(world)

    ids =
      for i <- 0..(n - 1) do
        {:ok, id} = OdgnEcs.create(world)
        :ok = OdgnEcs.put(world, id, "pos", %{"x" => i, "y" => i * 2})
        :ok = OdgnEcs.put(world, id, "score", %{"v" => rem(i * 37, n)})
        :ok = OdgnEcs.put(world, id, "meta", %{"label" => "entity-#{i}"})
        id
      end

    :ok = OdgnEcs.commit(world)
    {world, List.to_tuple(ids)}
  end

  def run(label, n, sparse_count, iterations, opts, open_args) do
    # 1. Rerun select
    {w1, ids1} = setup(n, open_args)
    q_opts = Keyword.take(opts, [:with, :where, :order_by])
    select_names = Keyword.get(opts, :select, [])
    offset = Keyword.get(opts, :offset, 0)
    limit = Keyword.get(opts, :limit, nil)

    {rerun_us, _} =
      :timer.tc(fn ->
        for it <- 0..(iterations - 1) do
          :ok = OdgnEcs.begin(w1)

          for k <- 0..(sparse_count - 1) do
            id = elem(ids1, rem(it * 13 + k * 7, n))
            :ok = OdgnEcs.put(w1, id, "pos", %{"x" => it + k, "y" => it * 2})
            :ok = OdgnEcs.put(w1, id, "score", %{"v" => rem(it * 19 + k * 11, n)})
          end

          :ok = OdgnEcs.commit(w1)
          select_opts =
            if limit == nil,
              do: q_opts,
              else: Keyword.put(q_opts, :limit, offset + limit)

          rows = OdgnEcs.select(w1, select_names, select_opts)
          _sliced = Enum.drop(rows, offset)
        end
      end)

    OdgnEcs.close(w1)

    # 2. Subscription pull
    {w2, ids2} = setup(n, open_args)
    {:ok, sub, _} = OdgnEcs.subscribe(w2, opts)

    {pull_us, _} =
      :timer.tc(fn ->
        for it <- 0..(iterations - 1) do
          :ok = OdgnEcs.begin(w2)

          for k <- 0..(sparse_count - 1) do
            id = elem(ids2, rem(it * 13 + k * 7, n))
            :ok = OdgnEcs.put(w2, id, "pos", %{"x" => it + k, "y" => it * 2})
            :ok = OdgnEcs.put(w2, id, "score", %{"v" => rem(it * 19 + k * 11, n)})
          end

          :ok = OdgnEcs.commit(w2)
          {:ok, _delta} = Subscription.pull(sub)
        end
      end)

    Subscription.dispose(sub)
    OdgnEcs.close(w2)

    rerun_ms = rerun_us / 1000
    pull_ms = pull_us / 1000
    speedup = rerun_ms / max(pull_ms, 0.001)

    IO.puts(
      "#{String.pad_trailing(label, 48)} rerun=#{:erlang.float_to_binary(rerun_ms, decimals: 2)}ms  pull=#{:erlang.float_to_binary(pull_ms, decimals: 2)}ms  speedup=#{:erlang.float_to_binary(speedup, decimals: 1)}x"
    )
  end
end

scenarios = [
  {"unordered (N=2000, k=1)", [with: ["pos"], select: ["pos", "meta"]]},
  {"ordered (N=2000, k=1)", [with: ["pos"], order_by: [{"score", "v", :desc}], select: ["pos", "score"]]},
  {"paginated offset=50 limit=25 (N=2000, k=1)",
   [with: ["pos"], order_by: [{"score", "v", :desc}], offset: 50, limit: 25, select: ["pos", "score"]]}
]

IO.puts("=== Elixir Query Subscription Sparse-Change Benchmark ===")

backends =
  [{"memory", []}] ++
    if(Application.ensure_started(:mnesia) == :ok, do: [{"mnesia", [[backend: Mnesia]]}], else: []) ++
    if(Code.ensure_loaded?(OdgnEcs.SQLite), do: [{"sqlite", [":memory:"]}], else: [])

for {backend_name, open_args} <- backends,
    {name, opts} <- scenarios do
  SubBench.run("#{backend_name} | #{name}", 2000, 1, 100, opts, open_args)
end
