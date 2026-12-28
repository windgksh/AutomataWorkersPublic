"""Recognize a bounded, pure subset of Python. Never evaluate a submission."""

import ast
import hashlib
import json
import sys

MAX = (1 << 53) - 1


class Unsupported(Exception):
    pass


def need(condition):
    if not condition:
        raise Unsupported


def tree(source):
    return ast.parse(source, mode="exec", feature_version=(3, 11))


# Structural matches, not text fragments. One extra statement, side effect,
# different rounding rule, or different shipping boundary invalidates a match.
TEMPLATES = {
    "checkout": """def run(item):
    subtotal = sum(price * quantity for price, quantity in item['lines'])
    net = subtotal * (100 - item['discount']) // 100
    return net + (0 if net >= 50000 else 3000)""",
    "price_sweep": """def run(item):
    discount, a, na, b, nb, c, nc, count = item
    fixed = b * nb + c * nc
    total = 0
    for i in range(count):
        gross = (a + i % 2501) * na + fixed
        net = gross * (100 - discount) // 100
        total += net + (3000 if net < 50000 else 0)
    return total""",
}


def named(node, name):
    return isinstance(node, ast.Name) and node.id == name


def call(node, name, arity=1):
    return (
        isinstance(node, ast.Call)
        and named(node.func, name)
        and len(node.args) == arity
        and not node.keywords
    )


def aggregate(expr):
    for name in ("sum", "max", "min", "len"):
        if call(expr, name) and named(expr.args[0], "item"):
            return name
    if not call(expr, "sum"):
        return None
    arg = expr.args[0]
    if call(arg, "range") and named(arg.args[0], "item"):
        return "range_sum"
    if not isinstance(arg, (ast.GeneratorExp, ast.ListComp)):
        return None
    need(len(arg.generators) == 1)
    gen = arg.generators[0]
    need(not gen.ifs and not gen.is_async and isinstance(gen.target, ast.Name))
    x = gen.target.id
    need(x != "__debug__")
    value = arg.elt
    square = (
        isinstance(value, ast.BinOp)
        and named(value.left, x)
        and (
            (isinstance(value.op, ast.Mult) and named(value.right, x))
            or (isinstance(value.op, ast.Pow) and literal(value.right) == 2)
        )
    )
    need(square or named(value, x))
    if named(gen.iter, "item"):
        return "squares" if square else "sum"
    # A list comprehension over a large range could exhaust VM memory.
    need(isinstance(arg, ast.GeneratorExp))
    need(call(gen.iter, "range") and named(gen.iter.args[0], "item"))
    return "range_squares" if square else "range_sum"


def literal(node):
    if isinstance(node, ast.Constant) and type(node.value) is int:
        return node.value
    return None


def scalar(body):
    """Lower straight-line integer arithmetic to a tiny postfix expression.

    Each local assignment must be used. No branching, Python calls outside
    the explicit list, mutation, or implicit conversion may disappear.
    """
    fields, locals_, used = [], {}, set()

    def field(key):
        if key not in fields:
            need(len(fields) < 12)
            fields.append(key)
        return ["v" + str(fields.index(key))]

    def instructions(node):
        if named(node, "item"):
            return field(None)
        if isinstance(node, ast.Name) and node.id in locals_:
            used.add(node.id)
            return locals_[node.id]
        if isinstance(node, ast.Subscript) and named(node.value, "item"):
            need(isinstance(node.slice, ast.Constant))
            key = node.slice.value
            need(type(key) is str and 0 < len(key) <= 80 and "\x00" not in key)
            key.encode("utf-8")
            return field(key)
        n = literal(node)
        if n is not None:
            need(0 <= n <= MAX)
            return ["c" + str(n)]
        if isinstance(node, ast.UnaryOp) and isinstance(node.op, ast.USub):
            return instructions(node.operand) + ["neg"]
        if isinstance(node, ast.BinOp):
            if isinstance(node.op, ast.Pow):
                need(literal(node.right) == 2)
                return instructions(node.left) + ["sq"]
            op = {
                ast.Add: "add",
                ast.Sub: "sub",
                ast.Mult: "mul",
                ast.FloorDiv: "div",
                ast.Mod: "mod",
            }.get(type(node.op))
            need(op is not None)
            if op in ("div", "mod"):
                need(literal(node.right) is not None and literal(node.right) > 0)
            return instructions(node.left) + instructions(node.right) + [op]
        if call(node, "abs"):
            return instructions(node.args[0]) + ["abs"]
        for op in ("min", "max"):
            if call(node, op, 2):
                return instructions(node.args[0]) + instructions(node.args[1]) + [op]
        raise Unsupported

    for stmt in body[:-1]:
        need(isinstance(stmt, ast.Assign) and len(stmt.targets) == 1)
        target = stmt.targets[0]
        need(isinstance(target, ast.Name) and target.id not in locals_)
        need(target.id not in ("item", "max", "min", "abs", "__debug__"))
        code = instructions(stmt.value)
        need(len(code) <= 64)
        locals_[target.id] = code
    code = instructions(body[-1].value)
    need(used == set(locals_) and 1 < len(code) <= 64 and fields)
    return {"kernel": "integer", "program": code, "fields": fields}


def analyze(source):
    if not isinstance(source, str) or len(source.encode()) > 16384:
        return None
    try:
        module = tree(source)
        need(sum(1 for _ in ast.walk(module)) <= 192 and len(module.body) == 1)
        fn = module.body[0]
        need(isinstance(fn, ast.FunctionDef) and fn.name == "run")
        need(
            not fn.decorator_list
            and not fn.returns
            and not getattr(fn, "type_params", None)
        )
        args = fn.args
        need(not args.posonlyargs and not args.kwonlyargs and not args.defaults)
        need(not args.vararg and not args.kwarg and len(args.args) == 1)
        need(args.args[0].arg == "item" and not args.args[0].annotation)
        body = fn.body
        need(1 <= len(body) <= 10 and isinstance(body[-1], ast.Return))
        if len(body) == 1:
            kernel = aggregate(body[-1].value)
            if kernel:
                return {"kernel": kernel}
        elif isinstance(body[0], ast.Assign):
            signature = ast.dump(module)
            for key, template in TEMPLATES.items():
                if signature == ast.dump(tree(template)):
                    return {"kernel": key}
        return scalar(body)
    except (
        Unsupported,
        SyntaxError,
        ValueError,
        RecursionError,
        UnicodeError,
        OverflowError,
    ):
        return None


def workload_shape(source):
    """Group simple maps by syntax without using the group as an execution key."""
    try:
        module = tree(source)
        if len(module.body) != 1 or not isinstance(module.body[0], ast.FunctionDef):
            return None
        fn = module.body[0]
        if fn.name != "run" or len(fn.args.args) != 1 or fn.decorator_list:
            return None
        # Only rename locals in a single lexical scope. Keep literals, calls,
        # accessed attributes, operators and control flow intact.
        names = {fn.args.args[0].arg: 0}
        for node in ast.walk(fn):
            if node is not fn and isinstance(
                node,
                (
                    ast.FunctionDef,
                    ast.AsyncFunctionDef,
                    ast.Lambda,
                    ast.ClassDef,
                    ast.Global,
                    ast.Nonlocal,
                    ast.comprehension,
                ),
            ):
                return None
            if isinstance(node, ast.Name) and isinstance(node.ctx, ast.Store):
                names.setdefault(node.id, len(names))
        fn.args.args[0].arg = "$0"
        for node in ast.walk(fn):
            if isinstance(node, ast.Name) and node.id in names:
                node.id = f"${names[node.id]}"
        return hashlib.sha256(ast.dump(module).encode()).hexdigest()
    except (SyntaxError, ValueError, RecursionError, UnicodeError, OverflowError):
        return None


if __name__ == "__main__":
    # Isolated subprocess. Keep hostile or deeply nested syntax out of the
    # long-lived main process. Malformed input simply retains Python execution.
    import resource

    resource.setrlimit(resource.RLIMIT_CPU, (1, 1))
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
    if sys.platform == "linux":
        resource.setrlimit(resource.RLIMIT_AS, (128 << 20, 128 << 20))
    inspect = workload_shape if sys.argv[1:] == ["--shape"] else analyze
    print(json.dumps(inspect(sys.stdin.buffer.read(16385).decode("utf-8"))))
