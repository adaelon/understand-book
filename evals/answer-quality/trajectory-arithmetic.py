"""Recalculate transcribed claims against the delivered answer; no model or metrics service."""
import argparse
import json
from fractions import Fraction
from pathlib import Path


def q(value):
    return Fraction(str(value))


def check(quote, answer):
    if not quote or quote not in answer:
        raise ValueError(f"Claim is absent from the delivered answer: {quote}")


def bag_reference():
    # Six equiprobable combinations: choose a bag (1/2), then one ball (1/3).
    red = {"A": 2, "B": 1}
    joint = {bag: q("1/2") * count / 3 for bag, count in red.items()}
    denominator = sum(joint.values())
    return {
        "paths": 6, "red_paths": sum(red.values()), "a_red_paths": red["A"],
        "b_red_paths": red["B"], "path_probability": q("1/2") / 3,
        "a_red": joint["A"], "b_red": joint["B"], "red": denominator,
        "red_given_a": q(red["A"]) / 3,
        "posterior": joint["A"] / denominator, "normalizer": 1 / denominator,
    }


def audit(answer, claims):
    rows = []
    for claim in claims:
        check(claim["quote"], answer)
        if claim["kind"] == "gold":
            # Inputs are transcribed in USD, USD/troy ounce and troy ounces.
            amount, price = q(claim["usd"]), q(claim["usd_per_oz"])
            expected = amount / price
            if "more_than_oz" in claim:
                lower = q(claim["more_than_oz"])
                upper = q(claim["less_than_oz"])
                agrees = lower < expected < upper
                inverse = f"{lower * price} < USD < {upper * price}"
            else:
                ounces, resolution = q(claim["oz"]), q(claim.get("rounded_to_oz", 0))
                agrees = abs(ounces - expected) * 2 <= resolution
                inverse = f"{ounces * price} USD"
            rows.append(dict(quote=claim["quote"], expected=f"{expected} oz",
                             multiplication_back=inverse, agrees=agrees))
        elif claim["kind"] == "bag":
            expected = bag_reference()[claim["quantity"]]
            rows.append(dict(quote=claim["quote"], quantity=claim["quantity"],
                             expected=str(expected), agrees=q(claim["value"]) == expected))
        else:
            raise ValueError(f"Unknown calculation: {claim['kind']}")
    if not rows:
        raise ValueError("Supply the answer's numerical claims and exact quotations.")
    return rows


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("claims", type=Path, help="JSON with answer_file and claims")
    args = cli.parse_args()
    packet = json.loads(args.claims.read_text(encoding="utf-8-sig"))
    answer = (args.claims.parent / packet["answer_file"]).read_text(encoding="utf-8-sig")
    results = audit(answer, packet["claims"])
    print(json.dumps(results, ensure_ascii=False, indent=2))
    raise SystemExit(0 if all(row["agrees"] for row in results) else 1)
