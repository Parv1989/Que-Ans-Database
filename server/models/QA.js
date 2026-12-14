const mongoose = require('mongoose');

const QASchema = new mongoose.Schema(
  {
    question: {
      type: String,
      required: true,
      trim: true
    },
    answer: {
      type: String,
      required: true,
      trim: true
    },
    // Shared exercise metadata used by printable and interactive academic tools.
    questionHeading: {
      type: String,
      trim: true,
      default: ''
    },
    questionType: {
      type: String,
      enum: ['short-answer', 'fill-blank', 'multiple-choice', 'true-false'],
      default: 'short-answer',
      index: true
    },
    choices: {
      type: [String],
      default: []
    },
    marks: {
      type: Number,
      min: 1,
      default: 1
    },
    // Detailed educational answer stored in database, shown when user clicks "Explain simply"
    detailedAnswer: {
      type: String,
      trim: true,
      default: ''
    },
    // Extra phrases/words admin wants this question to match on,
    // e.g. question = "How do I get my refund?" keywords = ["refund", "money back", "return payment"]
    keywords: {
      type: [String],
      default: []
    },
    category: {
      type: String,
      trim: true,
      default: 'general'
    },
    className: {
      type: String,
      trim: true,
      default: 'All Classes',
      index: true
    },
    bookName: {
      type: String,
      trim: true,
      default: 'All Books',
      index: true
    },
    chapterName: {
      type: String,
      trim: true,
      default: 'All Chapters',
      index: true
    },
    // Optional diagram or illustration image URL for the question/answer
    imageUrl: {
      type: String,
      trim: true,
      default: ''
    },
    // Optional diagram or illustration image URL for the question itself
    questionImageUrl: {
      type: String,
      trim: true,
      default: ''
    },
    // how many times this answer has been served - useful for the admin dashboard
    hitCount: {
      type: Number,
      default: 0
    }
  },
  { timestamps: true }
);

module.exports = mongoose.model('QA', QASchema);
