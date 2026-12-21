defmodule OdgnEcs.Reload do
  @moduledoc """
  Preflight and atomic EDL and Script Reload for a running World. The Host
  serialises previews and application with gameplay through the active Writer.
  Preflight reviews replacements without driving the Group. Application
  reserves the Group before writes and publishes after confirmed commit.
  """
  alias OdgnEdl.{Composition, Migrate, Record, Ref, References}
  alias OdgnEcs.Reload.{Apply, Reconcile, Validate}
  import Reconcile, only: [issue: 3, issue: 4, issue: 5]

  defstruct [:world, :composition, :build_composition, :adapter, :script_sources, :id, :version]

  @doc """
  Associate the World with its verified :composition and optional :adapter,
  :build_composition and :script_sources (loaded source by resolved path).
  An adapter provides reload_revision/1. To replace Scripts it also implements
  review_scripts/3 for read-only review and prepare_scripts/2 for reservation.
  """
  def new(world, opts) do
    original = Keyword.fetch!(opts, :composition)
    build = if world.edl_build && world.edl_build.hash == original.hash, do: original

    %__MODULE__{
      world: world,
      version: Apply.version(world),
      composition: original,
      build_composition: opts[:build_composition] || build,
      adapter: opts[:adapter],
      script_sources: Keyword.get(opts, :script_sources, %{}),
      id: make_ref()
    }
  end

  @doc """
  Apply a ready plan under the active Writer. Continue with the session
  returned in `{:applied, session, report}`. On `:recovery_required` stop
  and recover from committed World state.
  """
  defdelegate apply(session, plan), to: Apply, as: :run

  @doc """
  Preview %{edl: text_or_composition, options: read_options}. Returns
  {:ready, plan} or {reason, diagnostics}. Pass :scripts as a map of resolved paths to replacement sources.
  """
  def preflight(%__MODULE__{world: world} = session, candidate) do
    with :ok <- Apply.current(session),
         {:ok, identities} <- OdgnEcs.Inspect.entities(world, limit: 9_007_199_254_740_991),
         {:ok, composition} <-
           prepare(Map.get(candidate, :edl, session.composition), candidate[:options] || []) do
      live = Map.new(identities, &{&1.id, &1.lifetime})
      preview(session, candidate, composition, live)
    else
      {:error, :busy} ->
        {:busy, []}

      {:error, :unsupported_adapter} ->
        refused([
          issue(:restart_required, :unsupported_adapter, "Adapter must expose a code revision.")
        ])

      {:error, %OdgnEdl.Error{} = e} ->
        errors = if e.diagnostics == [], do: [e], else: e.diagnostics

        refused(
          Enum.map(errors, fn d ->
            d |> Map.from_struct() |> Map.delete(:diagnostics) |> Map.put(:status, :invalid)
          end)
        )

      {:error, reason} ->
        {:restart_required,
         [
           issue(
             :restart_required,
             :unavailable,
             "World inspection unavailable: #{inspect(reason)}"
           )
         ]}
    end
  end

  defp prepare(%Composition{} = composition, _), do: {:ok, composition}
  defp prepare(text, opts), do: OdgnEdl.compose(text, opts)

  defp preview(%{world: world, composition: original} = session, candidate, composition, live) do
    {defs, errors} = Validate.schemas(world, composition)
    owners = Record.script_owners(world)
    sources = Map.merge(session.script_sources, candidate[:scripts] || %{})

    edited =
      for {path, source} <- sources,
          Map.fetch(session.script_sources, path) != {:ok, source},
          do: path

    errors = evidence(session, composition, defs, owners, edited) ++ errors

    {review, errors} =
      if Enum.any?(errors, &(&1.kind in [:script_changed, :missing_script_source])) do
        {nil, errors}
      else
        review_scripts(session, owners, edited, sources, errors)
      end

    names = Record.live_definition_names(world)
    deleted = Record.deleted_definition_names(world)

    {matches, gone, problems} =
      match_names(original.entities, composition.entities, names, deleted)

    ids = for {entity, _, id, :live} <- matches, into: %{}, do: {entity.name, id}
    missing = for {entity, _, _, :missing} <- matches, into: MapSet.new(), do: entity.name

    stored =
      Map.new(OdgnEcs.select(world, Map.keys(OdgnEcs.definitions(world)) -- ["edl_definition"]))

    context = %{
      stored: stored,
      defs: defs,
      live: live,
      ids: ids,
      missing: missing,
      previous: Map.new(original.entities, &{&1.name, &1})
    }

    {rows, errors} =
      Enum.map_reduce(matches, problems ++ errors, fn match, acc ->
        {row, problems} = project(world, match, context)
        {row, problems ++ acc}
      end)

    projected =
      for {row, {entity, _, _, _}} <- Enum.zip(rows, matches), row.components, do: {entity, row}

    retained =
      Map.drop(stored, Map.values(ids)) |> Map.values()

    errors = Validate.constraints(defs, projected, retained, live) ++ errors

    if errors == [] do
      plan = %{
        session_id: session.id,
        composition: composition,
        entities: rows ++ gone,
        affected_scripts: affected_scripts(owners, composition, projected, edited),
        script_review: review && Map.take(review, [:changes, :findings]),
        script_sources: sources,
        diagnostics: []
      }

      {:ready, Apply.seal(session, plan, defs, review)}
    else
      refused(errors)
    end
  end

  defp match_names(original, entities, names, deleted) do
    named = Enum.filter(entities, & &1.name)
    targets = MapSet.new(named, & &1.name)
    all = Map.merge(deleted, names)

    problems =
      for entity <- original,
          entity.name,
          not Map.has_key?(all, entity.name),
          do:
            issue(
              :restart_required,
              :missing_baseline,
              "Definition name history is unavailable.",
              entity
            )

    {matches, {matched, errors}} =
      Enum.map_reduce(named, {MapSet.new(), problems}, fn %{name: name, was: was} = entity,
                                                          {used, errors} ->
        from =
          if was && Map.has_key?(all, was), do: was, else: name

        clash =
          MapSet.member?(used, from) or
            (is_binary(was) and was != name and
               (MapSet.member?(targets, was) or
                  (Map.has_key?(all, was) and Map.has_key?(all, name))))

        errors =
          if clash,
            do: [
              issue(:invalid, :invalid_rename, "Definition name has competing owners.", entity)
              | errors
            ],
            else: errors

        action =
          cond do
            names[from] -> :live
            deleted[from] -> :missing
            true -> :created
          end

        {{entity, from, all[from], action}, {MapSet.put(used, from), errors}}
      end)

    gone =
      for {name, id} <- Enum.sort(all),
          not MapSet.member?(matched, name),
          do: %{name: name, eid: id, action: :gone, components: nil}

    {matches, gone, errors}
  end

  defp project(world, {entity, from, id, action}, ctx) do
    renamed = from != entity.name
    identity = %{name: entity.name, eid: id, from: if(renamed, do: from), components: nil}

    if action == :missing do
      {Map.put(identity, :action, :missing), []}
    else
      baseline = if id, do: Record.edl_value_maps(world, id), else: %{}
      current = if id, do: Map.get(ctx.stored, id, %{}), else: %{}
      prior = ctx.previous[from]

      missing =
        for c <- Map.keys(if(prior && id, do: prior.components, else: %{})),
            not Map.has_key?(baseline, c),
            do:
              issue(
                :restart_required,
                :missing_baseline,
                "Missing authored Component history.",
                entity,
                [c]
              )

      {authored, errors} = Validate.materialise(entity, prior, baseline, ctx)
      errors = missing ++ errors
      {merged, conflicts} = Reconcile.merge(entity, baseline, current, authored)

      action =
        cond do
          is_nil(id) -> :created
          renamed -> :renamed
          true -> :existing
        end

      row =
        Map.merge(identity, merged)
        |> Map.merge(%{action: action, lifetime: ctx.live[id], authored: authored})

      # Invalid or unresolved values are not Component removals.
      conflicts =
        Enum.reject(conflicts, fn conflict ->
          Enum.any?(errors, &List.starts_with?(&1.path, conflict.path))
        end)

      {row, errors ++ conflicts}
    end
  end

  defp affected_scripts(owners, composition, projected, paths) do
    atoms = Map.new(composition.atoms, &{&1.name, &1.extends})

    edited =
      for {entity, row} <- projected,
          row.eid,
          Enum.any?(row.changes, &(&1.action != :preserve)),
          do: {entity, row.eid}

    ids = MapSet.new(edited, &elem(&1, 1))

    bases =
      Enum.reduce(edited, MapSet.new(), fn {entity, _}, acc ->
        collect_bases(entity.extends, atoms, acc)
      end)

    edited_paths = Map.from_keys(paths, true)

    owners
    |> Enum.filter(fn
      %{src: src} when is_map_key(edited_paths, src) -> true
      %{kind: :entity, eid: eid} -> MapSet.member?(ids, eid)
      %{kind: :atom, name: name} -> MapSet.member?(bases, name)
    end)
    |> Enum.map(& &1.src)
    |> Enum.uniq()
  end

  defp collect_bases(names, atoms, seen) do
    Enum.reduce(names, seen, fn name, acc ->
      if MapSet.member?(acc, name),
        do: acc,
        else: collect_bases(atoms[name], atoms, MapSet.put(acc, name))
    end)
  end

  defp review_scripts(_, _, [], _, errors), do: {nil, errors}

  defp review_scripts(session, owners, edited, sources, errors) do
    edits =
      for o <- owners, o.src in edited, do: {o, session.script_sources[o.src], sources[o.src]}

    with %module{} = adapter <- session.adapter,
         true <- function_exported?(module, :review_scripts, 3),
         {:ok, review} <- module.review_scripts(adapter, session.world, edits) do
      {review, errors}
    else
      _ ->
        {nil,
         [
           issue(
             :restart_required,
             :script_changed,
             "The loaded Group cannot safely replace these Scripts."
           )
           | errors
         ]}
    end
  end

  defp evidence(
         %{world: world, composition: original} = session,
         composition,
         defs,
         owners,
         edited
       ) do
    errors =
      if Record.hash(world) != original.hash,
        do: [
          issue(
            :restart_required,
            :missing_baseline,
            "Composition does not match the built World."
          )
        ],
        else: []

    evidence = world.edl_build
    build = session.build_composition

    verified =
      if build do
        is_nil(evidence) or evidence.hash == build.hash
      else
        evidence &&
          (evidence.hash == original.hash or
             (not evidence.anonymous and not Enum.any?(original.entities, &is_nil(&1.name))))
      end

    errors =
      cond do
        !verified ->
          [
            issue(
              :restart_required,
              :missing_build,
              "The original Build Composition is required."
            )
            | errors
          ]

        anonymous(build || original) != anonymous(composition) ->
          anon =
            Enum.find(composition.entities, &is_nil(&1.name)) ||
              Enum.find((build || original).entities, &is_nil(&1.name))

          [
            issue(:restart_required, :anonymous_changed, "Anonymous Entity changed.", anon)
            | errors
          ]

        true ->
          errors
      end

    paths = MapSet.new(owners, & &1.src)
    sources = session.script_sources

    errors =
      if Enum.any?(paths, &(not Map.has_key?(sources, &1))),
        do: [
          issue(:restart_required, :missing_script_source, "Loaded Script source is unavailable.")
          | errors
        ],
        else: errors

    active = session.adapter != nil or MapSet.size(paths) > 0 or map_size(sources) > 0

    changed =
      dispatch(original) != dispatch(composition) or
        map_size(defs) != map_size(OdgnEcs.definitions(world))

    new_script =
      Enum.any?(dispatch(composition), fn {_, _, src} -> src && not MapSet.member?(paths, src) end)

    if (active and changed) or new_script or Enum.any?(edited, &(not MapSet.member?(paths, &1))),
      do: [
        issue(
          :restart_required,
          :script_changed,
          "Script compatibility requires runtime verification."
        )
        | errors
      ],
      else: errors
  end

  defp anonymous(composition) do
    for e <- composition.entities, is_nil(e.name) do
      {values, _} =
        References.map_refs(e.components, nil, fn ref, _, _ -> {%Ref{name: ref.name}, nil} end)

      {e.extends, values}
    end
  end

  defp dispatch(composition) do
    for e <- composition.atoms ++ composition.entities,
        do: {e.name, e.extends, Migrate.script_src(e.own, composition.path)}
  end

  defp refused(errors) do
    status =
      Enum.find([:invalid, :restart_required, :conflict], fn status ->
        Enum.any?(errors, &(&1.status == status))
      end)

    {status,
     Enum.sort_by(errors, fn d -> {d.source, d.line, d.column, d.kind, d.name, d.path} end)}
  end
end
