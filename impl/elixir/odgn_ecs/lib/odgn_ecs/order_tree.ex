defmodule OdgnEcs.OrderTree do
  @moduledoc false
  # ETS-backed deterministic Order-Statistic AVL Tree.
  #
  # Stores each node as `{:node, nid, value, height, size, left_id, right_id}`
  # in the subscription's own ETS table so sparse insert/delete/rank/at touch
  # only O(log N) tiny rows instead of copying the entire tree across ETS.

  @type comparator(v) :: (v, v -> :lt | :eq | :gt)
  @type node_id :: pos_integer() | nil

  @spec from_sorted(:ets.tid(), [term()], pos_integer()) :: {node_id(), pos_integer()}
  def from_sorted(_table, [], next_id), do: {nil, next_id}

  def from_sorted(table, list, next_id) when is_list(list) do
    tuple = List.to_tuple(list)
    build_balanced(table, tuple, 0, tuple_size(tuple) - 1, next_id)
  end

  defp build_balanced(_table, _tuple, lo, hi, next_id) when lo > hi, do: {nil, next_id}

  defp build_balanced(table, tuple, lo, hi, next_id) do
    mid = div(lo + hi, 2)
    {left, next_id} = build_balanced(table, tuple, lo, mid - 1, next_id)
    {right, next_id} = build_balanced(table, tuple, mid + 1, hi, next_id)
    nid = next_id
    write_node(table, nid, elem(tuple, mid), left, right)
    {nid, next_id + 1}
  end

  @spec size(:ets.tid(), node_id()) :: non_neg_integer()
  def size(_table, nil), do: 0
  def size(table, nid), do: :ets.lookup_element(table, {:node, nid}, 4)

  defp height(_table, nil), do: 0
  defp height(table, nid), do: :ets.lookup_element(table, {:node, nid}, 3)

  defp read_node(table, nid) do
    [{_, value, h, s, left, right}] = :ets.lookup(table, {:node, nid})
    {value, h, s, left, right}
  end

  defp write_node(table, nid, value, left, right) do
    h = max(height(table, left), height(table, right)) + 1
    s = size(table, left) + size(table, right) + 1
    :ets.insert(table, {{:node, nid}, value, h, s, left, right})
    nid
  end

  @spec insert(:ets.tid(), node_id(), v, comparator(v), pos_integer()) ::
          {node_id(), pos_integer()}
        when v: var
  def insert(table, nil, value, _cmp, next_id) do
    :ets.insert(table, {{:node, next_id}, value, 1, 1, nil, nil})
    {next_id, next_id + 1}
  end

  def insert(table, nid, value, cmp, next_id) do
    {v, _, _, left, right} = read_node(table, nid)

    case cmp.(value, v) do
      :lt ->
        {new_left, next_id} = insert(table, left, value, cmp, next_id)
        {balance(table, nid, v, new_left, right), next_id}

      :gt ->
        {new_right, next_id} = insert(table, right, value, cmp, next_id)
        {balance(table, nid, v, left, new_right), next_id}

      :eq ->
        write_node(table, nid, value, left, right)
        {nid, next_id}
    end
  end

  @spec delete(:ets.tid(), node_id(), v, comparator(v)) :: node_id() when v: var
  def delete(_table, nil, _value, _cmp), do: nil

  def delete(table, nid, value, cmp) do
    {v, _, _, left, right} = read_node(table, nid)

    case cmp.(value, v) do
      :lt ->
        new_left = delete(table, left, value, cmp)
        balance(table, nid, v, new_left, right)

      :gt ->
        new_right = delete(table, right, value, cmp)
        balance(table, nid, v, left, new_right)

      :eq ->
        cond do
          left == nil ->
            :ets.delete(table, {:node, nid})
            right

          right == nil ->
            :ets.delete(table, {:node, nid})
            left

          true ->
            {succ_val, new_right} = pop_min(table, right)
            balance(table, nid, succ_val, left, new_right)
        end
    end
  end

  defp pop_min(table, nid) do
    {v, _, _, left, right} = read_node(table, nid)

    if left == nil do
      :ets.delete(table, {:node, nid})
      {v, right}
    else
      {min_val, new_left} = pop_min(table, left)
      {min_val, balance(table, nid, v, new_left, right)}
    end
  end

  defp balance(table, nid, v, left, right) do
    bf = height(table, left) - height(table, right)

    cond do
      bf > 1 ->
        {lv, _, _, ll, lr} = read_node(table, left)

        if height(table, ll) >= height(table, lr) do
          write_node(table, nid, v, lr, right)
          write_node(table, left, lv, ll, nid)
        else
          {lrv, _, _, lrl, lrr} = read_node(table, lr)
          write_node(table, left, lv, ll, lrl)
          write_node(table, nid, v, lrr, right)
          write_node(table, lr, lrv, left, nid)
        end

      bf < -1 ->
        {rv, _, _, rl, rr} = read_node(table, right)

        if height(table, rr) >= height(table, rl) do
          write_node(table, nid, v, left, rl)
          write_node(table, right, rv, nid, rr)
        else
          {rlv, _, _, rll, rlr} = read_node(table, rl)
          write_node(table, nid, v, left, rll)
          write_node(table, right, rv, rlr, rr)
          write_node(table, rl, rlv, nid, right)
        end

      true ->
        write_node(table, nid, v, left, right)
    end
  end

  @spec rank(:ets.tid(), node_id(), v, comparator(v)) :: non_neg_integer() | nil when v: var
  def rank(table, root, value, cmp), do: do_rank(table, root, value, cmp, 0)

  defp do_rank(_table, nil, _value, _cmp, _acc), do: nil

  defp do_rank(table, nid, value, cmp, acc) do
    {v, _, _, left, right} = read_node(table, nid)

    case cmp.(value, v) do
      :lt -> do_rank(table, left, value, cmp, acc)
      :gt -> do_rank(table, right, value, cmp, acc + size(table, left) + 1)
      :eq -> acc + size(table, left)
    end
  end

  @spec at(:ets.tid(), node_id(), integer()) :: term()
  def at(_table, nil, _index), do: nil
  def at(_table, _root, index) when index < 0, do: nil

  def at(table, nid, index) do
    {v, _, s, left, right} = read_node(table, nid)

    if index >= s do
      nil
    else
      left_size = size(table, left)

      cond do
        index < left_size -> at(table, left, index)
        index > left_size -> at(table, right, index - left_size - 1)
        true -> v
      end
    end
  end
end
