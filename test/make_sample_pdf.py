#!/usr/bin/env python3
"""Generate a clearly-fictional sample report PDF used to test the agent.

Usage: python3 test/make_sample_pdf.py [output.pdf]
Requires: pip install reportlab
"""
import os
import sys

from reportlab.lib.enums import TA_JUSTIFY
from reportlab.lib.pagesizes import A4
from reportlab.lib.styles import ParagraphStyle, getSampleStyleSheet
from reportlab.lib.units import cm
from reportlab.platypus import Paragraph, SimpleDocTemplate, Spacer

TITLE = "Acme Analytics Ltd."
SUBTITLE = "2026 Mid-Year Performance Report (sample document)"

SECTIONS = [
    (
        "1. Executive Overview",
        "This report reviews the operational and financial performance of Acme Analytics Ltd. "
        "for the first half of fiscal year 2026 (January to June). Acme Analytics is a fictional "
        "sample company that sells a business-intelligence platform to mid-market and enterprise "
        "customers. The report covers financial results, product and engineering progress, "
        "customer metrics, key risks, and management recommendations for the second half of the "
        "year; all figures are illustrative sample data. Compared with the same period last year, "
        "the company grew revenue, improved gross margin, reduced its monthly burn, and shipped "
        "the largest release in its history. At the same time, the report identifies four material "
        "risks - cloud concentration, a data-engineering hiring gap, currency exposure, and "
        "customer concentration - and proposes a set of concrete actions for the second half of 2026.",
    ),
    (
        "2. Financial Performance",
        "Total revenue for H1 2026 reached 12.4 million dollars, an increase of 18 percent year "
        "over year, driven mainly by expansion within existing enterprise accounts. Annual "
        "recurring revenue (ARR) closed the period at 14.8 million dollars, up from 12.1 million "
        "dollars at the end of December 2025. Gross margin improved to 41.3 percent, compared "
        "with 37.8 percent in H1 2025, primarily as a result of the infrastructure consolidation "
        "project completed in March. Adjusted EBITDA was negative 0.9 million dollars, a "
        "significant improvement from negative 2.1 million dollars in the first half of last "
        "year. Monthly net burn was reduced to approximately 180 thousand dollars, giving the "
        "company an estimated cash runway of 26 months at the current plan. Revenue concentration "
        "by segment was: enterprise 58 percent, mid-market 27 percent, and SMB 15 percent. "
        "Average contract value for new enterprise deals rose to 119 thousand dollars per year. "
        "Management reiterates its full-year 2026 guidance of 26 to 28 million dollars in revenue "
        "and expects to reach operating break-even in the second half of 2027, two quarters "
        "earlier than previously forecast.",
    ),
    (
        "3. Product and Engineering",
        "In February 2026 the company shipped platform version 3.0, the largest release in its "
        "history, including a redesigned query engine and a new charting layer. As a result, p95 "
        "dashboard latency dropped by 35 percent, from 1,200 milliseconds to 780 milliseconds. "
        "Four new analytics modules were launched during the period: Cohort Explorer, Anomaly "
        "Alerts, Revenue Attribution, and Data Quality Score. Adoption of the new modules reached "
        "42 percent of active workspaces within four months of launch. API version 2 became "
        "generally available in April and served 3.1 billion requests in H1 with an uptime of "
        "99.97 percent. The multi-region deployment for EU customers was completed in May, "
        "reducing median query time for European users from 950 to 410 milliseconds. Engineering "
        "headcount grew from 31 to 38, and the ratio of engineering hours spent on new features "
        "versus maintenance improved from 45/55 to 62/38. Two technical-debt initiatives - the "
        "legacy ingestion pipeline rewrite and the test-coverage program - are 70 percent "
        "complete and are expected to finish in the third quarter.",
    ),
    (
        "4. Customers and Market",
        "Active customers grew 22 percent year over year, from 1,018 to 1,240 accounts. Net "
        "promoter score improved from 54 to 61, the highest level recorded by the company. "
        "Annualized logo churn fell from 4.7 to 3.2 percent, driven mainly by improvements in "
        "onboarding and customer-success coverage for accounts below 20 thousand dollars ARR. "
        "Expansion revenue contributed 31 percent of new bookings in the first half. By vertical, "
        "revenue is distributed as follows: fintech 31 percent, e-commerce 24 percent, healthcare "
        "18 percent, logistics 12 percent, and other 15 percent. The company signed its largest "
        "contract to date - a three-year, 1.4 million dollar agreement with a European neobank - "
        "and the top ten accounts now represent 34 percent of ARR. Support operations maintained "
        "a first-response SLA of 99.2 percent under two hours. Win rate against the two primary "
        "competitors improved from 28 to 36 percent, while average sales-cycle length remained "
        "flat at 47 days for mid-market and 96 days for enterprise.",
    ),
    (
        "5. Risks and Challenges",
        "Management identifies four material risks. First, cloud concentration: all US customer "
        "data is still processed in a single cloud region, creating availability and compliance "
        "risk; the US multi-region migration is not expected before the fourth quarter of 2026. "
        "Second, a data-engineering hiring gap: four open roles have remained unfilled for more "
        "than three months, delaying the data-quality roadmap by roughly six weeks. Third, "
        "currency exposure: approximately 28 percent of operating costs are denominated in euros, "
        "and the company currently hedges none of this exposure. Fourth, customer concentration: "
        "the single largest customer accounts for 9 percent of ARR, and the loss of this account "
        "would reduce ARR growth by roughly one third over the following twelve months. Additional "
        "challenges include rising sales-cycle length in the enterprise segment and a competitive "
        "market in which two well-funded rivals have cut list prices by 15 percent.",
    ),
    (
        "6. Recommendations",
        "Management recommends six actions for the second half of 2026: (1) complete the US "
        "multi-region deployment by the end of the third quarter to remove the availability risk; "
        "(2) hire four data engineers and one analytics lead by the end of the third quarter, "
        "using the approved 600 thousand dollar recruiting budget; (3) raise the price of the Pro "
        "tier by 5 percent effective September 1, which is expected to add roughly 340 thousand "
        "dollars of ARR in 2027 with churn impact under 1 percent; (4) launch EU data residency "
        "as generally available in October to unlock an estimated 1.1 million dollars in "
        "pipeline; (5) begin hedging at least half of euro-denominated costs; and (6) pilot a "
        "channel-partnership program with three regional system integrators in the fourth "
        "quarter. Progress against these actions will be reviewed monthly by the executive team "
        "and reported in the year-end report.",
    ),
    (
        "7. Conclusion",
        "The first half of 2026 was the strongest half-year in the company's history: revenue "
        "grew 18 percent, gross margin passed 40 percent, monthly burn fell by more than half, "
        "and the 3.0 platform release significantly improved product adoption. The main "
        "challenges are operational rather than commercial - cloud concentration, hiring, "
        "currency risk, and customer concentration. If the recommended actions are executed on "
        "schedule, management expects the company to enter 2027 with a credible path to "
        "operating break-even.",
    ),
]


def build(out_path: str) -> None:
    styles = getSampleStyleSheet()
    title_style = ParagraphStyle("T", parent=styles["Title"], fontSize=20, leading=26)
    sub_style = ParagraphStyle(
        "S", parent=styles["Normal"], fontSize=11, alignment=1, textColor="#555555"
    )
    h2 = ParagraphStyle("H", parent=styles["Heading2"], fontSize=13, leading=18, spaceBefore=14)
    body = ParagraphStyle(
        "B", parent=styles["Normal"], fontSize=10.5, leading=16, alignment=TA_JUSTIFY
    )

    doc = SimpleDocTemplate(
        out_path,
        pagesize=A4,
        topMargin=2.2 * cm,
        bottomMargin=2.2 * cm,
        leftMargin=2.4 * cm,
        rightMargin=2.4 * cm,
        title="Acme Analytics 2026 Mid-Year Performance Report",
    )
    story = [Paragraph(TITLE, title_style), Paragraph(SUBTITLE, sub_style), Spacer(1, 14)]
    for heading, text in SECTIONS:
        story.append(Paragraph(heading, h2))
        story.append(Paragraph(text, body))
    doc.build(story)


if __name__ == "__main__":
    out = sys.argv[1] if len(sys.argv) > 1 else "test/sample.pdf"
    os.makedirs(os.path.dirname(out) or ".", exist_ok=True)
    build(out)
    print("written:", out, os.path.getsize(out), "bytes")
