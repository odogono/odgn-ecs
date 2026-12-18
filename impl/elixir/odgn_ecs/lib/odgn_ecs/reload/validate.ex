defmodule OdgnEcs.Reload.Validate do
  @moduledoc false
  alias OdgnEcs.Component
  alias OdgnEdl.{Migrate, Ref, References}
  import OdgnEcs.Reload.Reconcile, only: [issue: 5]

  def schemas(world, composition) do
    live = OdgnEcs.definitions(world)

    {defs, errors, _} =
      Enum.reduce(composition.definitions, {live, [], MapSet.new()}, fn %{name: name} = definition,
                                                                        {defs, errors, seen} ->
        {defs, errors} =
          with false <- name == "edl_definition" or MapSet.member?(seen, name),
               {:ok, c} <- Migrate.definition(definition),
               :ok <- Component.validate(c),
               :ok <- validate_defaults(c) do
            old = live[name]
            next = if old, do: %{old | columns: c.columns}, else: c

            problems =
              if old && old != next,
                do: [
                  issue(
                    :restart_required,
                    :schema_changed,
                    "Existing Component Definition changed.",
                    nil,
                    [name]
                  )
                ],
                else: []

            {Map.put(defs, name, next), problems ++ errors}
          else
            reason ->
              message =
                case reason do
                  {:error, e} -> e.message
                  true -> "Repeated or reserved Component Definition."
                end

              {defs, [issue(:invalid, :invalid_definition, message, nil, [name]) | errors]}
          end

        {defs, errors, MapSet.put(seen, name)}
      end)

    {defs, errors}
  end

  # Validate even unused defaults. Check time sentinels without reading the clock.
  defp validate_defaults(defn) do
    Enum.reduce_while(defn.columns, :ok, fn col, :ok ->
      case col.default != nil && checked(defn, col, col.default) do
        {:error, _} = error -> {:halt, error}
        _ -> {:cont, :ok}
      end
    end)
  end

  def materialise(entity, prior, baseline, context) do
    Enum.reduce(entity.components, {%{}, []}, fn {name, fields}, {rows, errors} ->
      defn = context.defs[name]

      if is_nil(defn) or name == "edl_definition" do
        {rows,
         [
           issue(:invalid, :unknown_component, "Unknown or reserved Component.", entity, [name])
           | errors
         ]}
      else
        extra = Map.keys(fields) -- Enum.map(defn.columns, & &1.name)

        unknown =
          for key <- extra,
              do:
                issue(:invalid, :unknown_property, "Unknown Component property.", entity, [
                  name,
                  key
                ])

        {row, errors} =
          Enum.reduce(defn.columns, {%{}, unknown ++ errors}, fn col, {row, errors} ->
            path = [name, col.name]

            value =
              case Map.fetch(fields, col.name) do
                {:ok, v} -> v
                :error -> default(col, prior && prior.components[name], baseline[name])
              end

            {bound, errors} =
              References.map_refs(value, errors, fn ref, suffix, acc ->
                acc =
                  if MapSet.member?(context.missing, ref.name),
                    do: [
                      issue(
                        :conflict,
                        :unknown_reference,
                        "Target deleted in play.",
                        entity,
                        path ++ suffix
                      )
                      | acc
                    ],
                    else: acc

                {Map.get(context.ids, ref.name, %Ref{name: ref.name}), acc}
              end)

            case checked(defn, col, bound) do
              :unrecorded ->
                # Missing blocks already have a diagnostic. Never invent a new time.
                if Map.has_key?(baseline, name) do
                  {row,
                   [
                     issue(
                       :restart_required,
                       :missing_baseline,
                       "Missing saved dynamic default.",
                       entity,
                       path
                     )
                     | errors
                   ]}
                else
                  {row, errors}
                end

              {:ok, v} ->
                errors =
                  if col.type == :eid and is_integer(v) and not is_map_key(context.live, v),
                    do: [
                      issue(
                        :conflict,
                        :unknown_reference,
                        "Reference has no live target.",
                        entity,
                        path
                      )
                      | errors
                    ],
                    else: errors

                {Map.put(row, col.name, v), errors}

              {:error, e} ->
                {row, [issue(:invalid, e.kind, e.message, entity, path) | errors]}
            end
          end)

        {Map.put(rows, name, row), errors}
      end
    end)
  end

  defp default(%{default: value, name: key}, prior, saved)
       when value in ~w(current_date current_time current_timestamp) do
    if is_map(prior) and not is_map_key(prior, key) do
      Map.get(saved || %{}, key, :unrecorded)
    else
      now = DateTime.utc_now() |> DateTime.truncate(:millisecond)

      case value do
        "current_date" -> Date.to_iso8601(DateTime.to_date(now))
        "current_time" -> Time.to_iso8601(DateTime.to_time(now))
        "current_timestamp" -> DateTime.to_iso8601(now)
      end
    end
  end

  defp default(col, _, _), do: col.default

  defp checked(_, _, :unrecorded), do: :unrecorded

  defp checked(_defn, %{type: type}, %Ref{} = ref) when type in [:int, :float, :eid],
    do: {:ok, ref}

  defp checked(defn, col, value) do
    if safe?(value) do
      v =
        if col.type in [:int, :eid] and is_float(value) and trunc(value) == value,
          do: trunc(value),
          else: value

      case Component.check(%{defn | columns: [%{col | default: nil}]}, %{col.name => v}) do
        {:ok, [checked]} -> {:ok, checked}
        error -> error
      end
    else
      {:error, OdgnEcs.Error.new(:invalid_value, "Number outside the shared range.")}
    end
  end

  defp safe?(v) when is_number(v), do: trunc(v) != v or abs(v) <= 9_007_199_254_740_991
  defp safe?(%Ref{}), do: true
  defp safe?(v) when is_map(v), do: Enum.all?(Map.values(v), &safe?/1)
  defp safe?(v) when is_list(v), do: Enum.all?(v, &safe?/1)
  defp safe?(_), do: true

  # Check unique values in complete projections, never a partially applied swap.
  def constraints(defs, rows, retained, live) do
    for {name, defn} <- defs, col <- defn.columns, col.unique, reduce: [] do
      errors ->
        path = [name, col.name]
        authored = Enum.map(rows, fn {e, row} -> {e, row.authored} end)

        final =
          Enum.map(retained, &{nil, &1}) ++ Enum.map(rows, fn {e, row} -> {e, row.components} end)

        {invalid, _} = collisions(authored, col, path, :invalid)
        {conflicts, keys} = collisions(final, col, path, :conflict)
        conflicts = Enum.reject(conflicts, fn d -> Enum.any?(invalid, &(&1.name == d.name)) end)

        ambiguous =
          if col.type != :eid and ambiguous?(keys, live),
            do: [
              issue(
                :restart_required,
                :unverified_identity,
                "Cannot establish uniqueness before ID allocation.",
                nil,
                path
              )
            ],
            else: []

        invalid ++ conflicts ++ ambiguous ++ errors
    end
  end

  # A future ID could coincide with a literal positive integer, even inside JSON.
  defp ambiguous?(keys, live) do
    symbols = Enum.filter(keys, &contains?(&1, fn v -> is_struct(v, Ref) end))
    numbers = Enum.filter(keys, &contains?(&1, fn v -> future_id?(v, live) end))

    Enum.any?(symbols, fn a ->
      Enum.any?(numbers, fn b -> a != b and possible?(a, b, live) end)
    end)
  end

  defp future_id?(n, live), do: is_integer(n) and n > 0 and not is_map_key(live, n)

  defp contains?(%Ref{} = ref, test), do: test.(ref)
  defp contains?(v, test) when is_map(v), do: contains?(Map.values(v), test)
  defp contains?(v, test) when is_list(v), do: Enum.any?(v, &contains?(&1, test))
  defp contains?(v, test), do: test.(v)

  defp possible?(a, b, _) when a == b, do: true
  defp possible?(%Ref{}, n, live), do: future_id?(n, live)
  defp possible?(n, %Ref{}, live), do: future_id?(n, live)

  defp possible?(a, b, live) when is_list(a) and is_list(b) and length(a) == length(b),
    do: Enum.all?(Enum.zip(a, b), fn {x, y} -> possible?(x, y, live) end)

  defp possible?(a, b, live) when is_map(a) and is_map(b) and map_size(a) == map_size(b),
    do: Enum.all?(a, fn {k, v} -> is_map_key(b, k) and possible?(v, b[k], live) end)

  defp possible?(_, _, _), do: false

  # Map keys use exact equality, including nested numbers.
  defp unique_key(%Ref{} = v), do: v
  defp unique_key(v) when is_float(v) and trunc(v) == v, do: trunc(v)
  defp unique_key(v) when is_map(v), do: Map.new(v, fn {k, x} -> {k, unique_key(x)} end)
  defp unique_key(v) when is_list(v), do: Enum.map(v, &unique_key/1)
  defp unique_key(v), do: v

  defp collisions(rows, col, path, status) do
    {errors, seen} =
      Enum.reduce(rows, {[], %{}}, fn {entity, row}, {errors, seen} ->
        value = get_in(row, path)

        key =
          if col.case_insensitive and is_binary(value),
            do: String.downcase(value, :ascii),
            else: unique_key(value)

        cond do
          is_nil(key) ->
            {errors, seen}

          entity && Map.has_key?(seen, key) ->
            other = seen[key]

            error =
              issue(
                status,
                :unique_conflict,
                "Another Entity has the same unique value.",
                entity,
                path
              )

            error =
              if other,
                do: %{
                  error
                  | related:
                      error.related ++
                        [
                          (get_in(other.provenance, path) || %{winner: other.meta}).winner.location
                        ]
                },
                else: error

            {[error | errors], seen}

          true ->
            {errors, Map.put(seen, key, entity)}
        end
      end)

    {errors, Map.keys(seen)}
  end
end
